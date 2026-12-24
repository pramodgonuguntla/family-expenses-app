/* Family Expenses — redesigned app (Sep 2026)
 *
 * How it stays fast and safe:
 *  - Everything the app shows comes from a copy kept on the phone (localStorage),
 *    so it opens instantly. A fresh copy is fetched from the Sheet in the
 *    background and swapped in.
 *  - Saves go into a small outbox on the phone and appear straight away. The
 *    outbox waits 5 seconds (the Undo window), then sends each change to the
 *    Sheet in order. If the phone is offline it keeps retrying. Each change
 *    carries a one-off client_ref so a retry can never write the same row twice.
 */
(function () {
  "use strict";

  var API = window.APPS_SCRIPT_URL;
  var PIN_KEY = "expenses_pin";          // same key as the old app, so no re-entry
  var CACHE_KEY = "fe2_cache";
  var QUEUE_KEY = "fe2_queue";
  var PREF_KEY = "fe2_prefs";
  var UNDO_MS = 5000;

  var GROUP_ORDER = ["Pramod Savings", "Shruthi Savings", "Others", "Pramod Credit", "Shruthi Credit"];
  var GROUP_COLOR = { "Pramod Savings": "#4A86E8", "Shruthi Savings": "#8E63CE", "Others": "#9AA0AC", "Pramod Credit": "#F2994A", "Shruthi Credit": "#E07798" };
  var EXTRA_COLORS = ["#2BB673", "#C2410C", "#0891B2", "#A21CAF", "#65A30D"];
  var INV_ORDER = ["Real Estate", "Equity", "Stocks", "Mutual Funds", "ESOP", "PF", "PPF", "NPS", "FD", "RD", "Gold", "Other"];
  var INV_COLOR = { "Real Estate": "#7C3AED", "Equity": "#2563EB", "Stocks": "#2563EB", "Mutual Funds": "#DC2626", "ESOP": "#DB2777", "PF": "#0891B2", "PPF": "#0D9488", "NPS": "#059669", "FD": "#0284C7", "RD": "#0EA5E9", "Gold": "#D97706", "Other": "#6B7280" };
  var OWNERS = ["Pramod", "Shruthi", "Hanu", "Joint"];
  var CAT_GROUPS = ["Monthly", "Investments", "Business", "Insurance", "Subscriptions", "Donations", "Income", "Other"];
  var NOT_PICKABLE = { "Transfer": 1, "Opening": 1, "To Be Solved": 1, "Uncategorized": 1, "": 1 };
  // Everyday spending is what the monthly limit covers. The categories below are
  // money out too, but are shown on their own; every other one is everyday.
  var LIMITS = { total: 85000, food: 21000, shopping: 12000, commute: 8500, subs: 5000, mobile: 3800 };
  var BUCKETS = [
    { key: "food", name: "Food and grocery", cats: ["Food", "Grocery"] },
    { key: "shopping", name: "Shopping", cats: ["Shopping"] },
    { key: "commute", name: "Commute", cats: ["Commute"] },
    { key: "subs", name: "Subscriptions", cats: ["Subscription"] },
    { key: "mobile", name: "Mobile and internet", cats: ["Mobile"] }
  ];
  var ONE_OFF = { "Travel": 1, "Education": 1, "Tax": 1, "Rent": 1 };
  var MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var MONTH_FULL = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

  // ---------------------------------------------------------------- state
  var D = load(CACHE_KEY, null);       // server data: accounts, categories, investments, loans, transactions
  var Q = load(QUEUE_KEY, []);         // outbox of pending changes
  var P = load(PREF_KEY, { lastAccount: null });
  var sync = { busy: false, offline: false, error: null, refreshing: false, flushes: 0 };
  var ui = {
    spendYm: null, spendOpen: {}, billsYm: null,
    catSort: "date", catSum: false, catYm: null,
    acctTab: "bank", expanded: {}, openMonths: {}, entriesShown: 60,
    fixOpen: null, rec: { acct: null, value: "", result: null },
    add: null
  };
  var memo = null;                     // derived data, rebuilt when D or Q change
  Q.forEach(function (o) { o.inflight = false; });
  var inApp = false;                   // true once we've navigated inside the app (so Back is safe)

  function load(k, dflt) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : dflt; } catch (e) { return dflt; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage full or blocked: app still works this session */ } }
  function saveQ() { save(QUEUE_KEY, Q); memo = null; }
  function savePrefs() { save(PREF_KEY, P); }

  // ---------------------------------------------------------------- helpers
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function inr(n) { return Math.round(Math.abs(n)).toLocaleString("en-IN"); }
  function fmt(n) { n = Number(n) || 0; return (n < 0 ? "−₹" : "₹") + inr(n); }
  function fmtSigned(n) { n = Number(n) || 0; return (n > 0 ? "+₹" : n < 0 ? "−₹" : "₹") + inr(n); }
  // For lists where money out is the normal case: plain ₹ for out, + for in.
  function fmtOut(n) { n = Number(n) || 0; return (n > 0 ? "+₹" : "₹") + inr(n); }
  function fmtK(n) { n = Math.abs(n); if (n >= 1e7) return (n / 1e7).toFixed(2) + " Cr"; if (n >= 1e5) return (n / 1e5).toFixed(1) + "L"; if (n >= 1000) return Math.round(n / 1000) + "k"; return String(Math.round(n)); }
  function fmtK1(n) { n = Math.abs(n); return n < 0.5 ? "—" : n >= 1000 && n < 99950 ? (n / 1000).toFixed(1) + "k" : fmtK(n); }
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function todayIso() { var d = new Date(); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function ymOf(iso) { return String(iso || "").slice(0, 7); }
  function curYm() { return todayIso().slice(0, 7); }
  function addYm(ym, n) { var y = +ym.slice(0, 4), m = +ym.slice(5, 7) - 1 + n; y += Math.floor(m / 12); m = ((m % 12) + 12) % 12; return y + "-" + pad(m + 1); }
  function ymShort(ym) { return MON[+ym.slice(5, 7) - 1]; }
  function ymLong(ym) { return MONTH_FULL[+ym.slice(5, 7) - 1] + " " + ym.slice(0, 4); }
  function dayMon(iso) { if (!iso) return ""; return +iso.slice(8, 10) + " " + MON[+iso.slice(5, 7) - 1]; }
  function relDay(iso) {
    if (!iso) return "";
    var t = todayIso(); if (iso === t) return "Today";
    var y = new Date(); y.setDate(y.getDate() - 1);
    if (iso === y.getFullYear() + "-" + pad(y.getMonth() + 1) + "-" + pad(y.getDate())) return "Yesterday";
    return dayMon(iso);
  }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function initials(n) { return String(n || "?").replace(/[^A-Za-z0-9 ]/g, "").trim().slice(0, 2).toUpperCase() || "?"; }
  function catOf(t) { var c = String(t.category || "").trim(); return c || "Uncategorized"; }
  function isUncat(t) { var c = String(t.category || "").trim(); return !c || c === "Uncategorized"; }
  var extraColorIdx = {};
  function groupColor(g) {
    if (GROUP_COLOR[g]) return GROUP_COLOR[g];
    if (!(g in extraColorIdx)) extraColorIdx[g] = Object.keys(extraColorIdx).length;
    return EXTRA_COLORS[extraColorIdx[g] % EXTRA_COLORS.length];
  }
  function icon(name) {
    var p = {
      back: '<path d="M15 6l-6 6 6 6"/>', close: '<path d="M6 6l12 12"/><path d="M18 6L6 18"/>',
      search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
      trash: '<path d="M4 7h16"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M6 7l1 13h10l1-13"/><path d="M9 7V4h6v3"/>',
      plus: '<circle cx="12" cy="12" r="9"/><path d="M12 8v8"/><path d="M8 12h8"/>',
      down: '<path d="M12 5v14"/><path d="M6 13l6 6 6-6"/>', check: '<path d="M20 6L9 17l-5-5"/>'
    }[name];
    return '<svg viewBox="0 0 24 24">' + p + "</svg>";
  }

  // ---------------------------------------------------------------- derived data
  // Server data with the outbox applied on top, so pending changes show at once.
  function M() {
    if (memo) return memo;
    var txns = (D && D.transactions ? D.transactions : []).map(function (t) { return Object.assign({}, t); });
    var byKey = {};
    txns.forEach(function (t) { byKey[t.account + "#" + t.id] = t; });
    var delta = {};
    function bump(acc, n) { delta[acc] = (delta[acc] || 0) + n; }
    var cats = (D && D.categories ? D.categories.slice() : []);
    Q.forEach(function (op) {
      var p = op.payload;
      if (op.action === "add_transaction") {
        txns.push({ id: "p-" + op.ref, account: p.account, date: p.date, details: p.details, category: p.category, amount: p.amount, balance: null, pending: true, ref: op.ref });
        bump(p.account, p.amount);
      } else if (op.action === "add_transfer") {
        txns.push({ id: "p-" + op.ref + "-a", account: p.from, date: p.date, details: p.details || ("Transfer to " + p.to), category: "Transfer", amount: -Math.abs(p.amount), balance: null, pending: true, ref: op.ref });
        txns.push({ id: "p-" + op.ref + "-b", account: p.to, date: p.date, details: p.details || ("Transfer from " + p.from), category: "Transfer", amount: Math.abs(p.amount), balance: null, pending: true, ref: op.ref });
        bump(p.from, -Math.abs(p.amount)); bump(p.to, Math.abs(p.amount));
      } else if (op.action === "update_transaction") {
        var t = byKey[p.account + "#" + p.id];
        if (t) { bump(p.account, p.amount - t.amount); Object.assign(t, { date: p.date, details: p.details, category: p.category, amount: p.amount, pending: true, balance: null }); }
      } else if (op.action === "delete_transaction") {
        var d = byKey[p.account + "#" + p.id];
        if (d) { bump(p.account, -d.amount); d._gone = true; }
      } else if (op.action === "add_category") {
        if (!cats.some(function (c) { return c.name === p.name; })) cats.push({ name: p.name, group_name: p.group_name });
      }
    });
    txns = txns.filter(function (t) { return !t._gone; });
    txns.sort(function (a, b) {
      if (a.date !== b.date) return a.date < b.date ? 1 : -1;
      if (a.pending !== b.pending) return a.pending ? -1 : 1;
      return (typeof b.id === "number" ? b.id : 1e9) - (typeof a.id === "number" ? a.id : 1e9);
    });
    var accounts = (D && D.accounts ? D.accounts : []).map(function (a) {
      return Object.assign({}, a, { balance: (a.balance || 0) + (delta[a.name] || 0) });
    });
    var lastEntry = {};
    txns.forEach(function (t) { if (t.date && (!lastEntry[t.account] || t.date > lastEntry[t.account])) lastEntry[t.account] = t.date; });
    var inv = D && D.investments ? D.investments : [];
    var loans = (D && D.loans ? D.loans : []).map(function (l) {
      var bal = -(l.outstanding || 0) + (delta[l.name] || 0);
      return Object.assign({}, l, { type: "loan", bucket: "Loans", balance: bal, outstanding: bal < 0 ? -bal : 0 });
    });
    var loanNames = {};
    loans.forEach(function (l) { loanNames[l.name] = 1; });
    var bank = 0, cards = 0;
    accounts.forEach(function (a) { if (a.type === "card") cards += a.balance; else bank += a.balance; });
    var invTotal = inv.reduce(function (s, i) { return s + (i.value || 0); }, 0);
    var loanTotal = loans.reduce(function (s, l) { return s + (l.outstanding || 0); }, 0);
    var groupOf = {};
    cats.forEach(function (c) { groupOf[c.name] = c.group_name; });
    memo = {
      groupOf: groupOf, txns: txns, accounts: accounts, loanNames: loanNames,
      // Loan ledgers stay out of spending, except their Transfer rows: an EMI
      // recorded as a transfer from the bank must still net to zero.
      household: txns.filter(function (t) { return !loanNames[t.account] || catOf(t) === "Transfer"; }), cats: cats, inv: inv, loans: loans, lastEntry: lastEntry,
      bank: bank, cards: cards, invTotal: invTotal, loanTotal: loanTotal,
      net: bank + cards + invTotal - loanTotal
    };
    return memo;
  }

  // Month totals, same rule as the old Activity tab: every category is summed
  // NET; "spent" is the sum of categories that come out negative.
  function monthStats(ym) {
    var by = {}, cnt = {};
    M().household.forEach(function (t) {
      if (ymOf(t.date) !== ym) return;
      var c = catOf(t);
      by[c] = (by[c] || 0) + t.amount; cnt[c] = (cnt[c] || 0) + 1;
    });
    var list = Object.keys(by).map(function (c) { return { name: c, net: by[c], count: cnt[c] }; });
    var spend = list.filter(function (c) { return c.net < -0.5; }).sort(function (a, b) { return a.net - b.net; });
    var income = list.filter(function (c) { return c.net > 0.5; }).sort(function (a, b) { return b.net - a.net; });
    return {
      by: by, spend: spend, income: income,
      spent: spend.reduce(function (s, c) { return s - c.net; }, 0),
      earned: income.reduce(function (s, c) { return s + c.net; }, 0)
    };
  }
  // Which part of the Spent screen a category belongs to.
  function kindOf(cat) {
    if (cat === "Home Loan") return "loan";
    if (ONE_OFF[cat]) return "oneoff";
    var g = M().groupOf[cat];
    if (g === "Transfer" || cat === "Transfer") return "transfer";
    if (g === "Income" || cat === "Opening") return "income";
    if (g === "Insurance") return "insurance";
    if (g === "Investments") return "invest";
    if (g === "Business" || g === "Other") return "oneoff";
    return "everyday";
  }
  // One month split the way the Spent screen shows it. Categories are summed
  // NET, so a refund lowers its own category. Amounts here are positive = out.
  function spentStats(ym, uptoDay) {
    var by = {}, out = { everyday: 0, insurance: 0, invest: 0, transfer: 0, cats: {}, oneoff: [], income: [] };
    M().household.forEach(function (t) {
      if (ymOf(t.date) !== ym || (uptoDay && +t.date.slice(8, 10) > uptoDay)) return;
      var c = catOf(t); by[c] = (by[c] || 0) - t.amount;
    });
    Object.keys(by).forEach(function (c) {
      var k = kindOf(c), v = by[c];
      if (k === "everyday") { out.everyday += v; out.cats[c] = v; }
      else if (k === "insurance" || k === "invest" || k === "transfer") out[k] += v;
      else if (k !== "loan" && v > 0.5) out.oneoff.push({ name: c, v: v });
      else if (k !== "loan" && v < -0.5) out.income.push({ name: c, v: -v });
    });
    out.oneoff.sort(byValue); out.income.sort(byValue);
    return out;
  }
  function byValue(a, b) { return b.v - a.v; }
  function total(list) { return list.reduce(function (s, x) { return s + x.v; }, 0); }
  // EMIs come from the loan ledgers, which also split interest from principal.
  function emiStats(ym) {
    var by = {}, out = { paid: 0, interest: 0, principal: 0, unknown: 0, loans: [], due: [] };
    var prev = addYm(ym, -1), last = {};
    M().txns.forEach(function (t) {
      if (!M().loanNames[t.account]) return;
      var c = catOf(t), m = ymOf(t.date);
      var pay = t.amount > 0 && c !== "Opening" && c !== "Disbursement";
      if (m === prev && pay && c !== "Transfer") last[t.account] = last[t.account] && last[t.account].amount > t.amount ? last[t.account] : t;
      if (m !== ym) return;
      var l = by[t.account] = by[t.account] || { name: t.account, paid: 0, interest: 0 };
      if (pay) l.paid += t.amount;
      else if (c === "Interest") l.interest -= t.amount;
    });
    M().loans.forEach(function (x) {
      var l = by[x.name];
      if (l && l.paid) {
        out.loans.push(l); out.paid += l.paid; out.interest += l.interest;
        if (l.interest) out.principal += l.paid - l.interest; else out.unknown += l.paid;
      } else if (last[x.name] && x.outstanding > 0) {
        out.due.push({ name: x.name, amount: last[x.name].amount, day: Math.min(+last[x.name].date.slice(8, 10), daysIn(ym)) });
      }
    });
    out.loans.sort(function (a, b) { return b.paid - a.paid; });
    return out;
  }
  function daysIn(ym) { return new Date(+ym.slice(0, 4), +ym.slice(5, 7), 0).getDate(); }
  function limits() { return Object.assign({}, LIMITS, P.limits); }
  // Accounts used often until recently, then silent: the month may be incomplete.
  function quietAccounts() {
    var today = todayIso(), out = [];
    var back = function (iso, n) { var d = new Date(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10) - n); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); };
    M().accounts.forEach(function (a) {
      var last = M().lastEntry[a.name];
      if (!last || last > back(today, 10) || last < back(today, 45)) return;
      var from = back(last, 30), n = M().txns.filter(function (t) { return t.account === a.name && t.date >= from; }).length;
      if (n >= 8) out.push({ name: a.name, last: last });
    });
    return out.sort(function (a, b) { return a.last < b.last ? -1 : 1; });
  }
  function health() {
    var transfer = 0, tbs = 0, tbsSum = 0, uncat = 0, uncatSum = 0;
    M().household.forEach(function (t) {
      var c = catOf(t);
      if (c === "Transfer") transfer += t.amount;
      if (c === "To Be Solved") { tbs++; tbsSum += t.amount; }
      if (isUncat(t)) { uncat++; uncatSum += t.amount; }
    });
    return { transfer: transfer, tbs: tbs, tbsSum: tbsSum, uncat: uncat, uncatSum: uncatSum };
  }
  function recentCutoff() { var d = new Date(); d.setDate(d.getDate() - 120); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function topCategories(kind, n) {
    var cut = recentCutoff(), c = {};
    M().household.forEach(function (t) {
      if (t.date < cut) return;
      var name = catOf(t); if (NOT_PICKABLE[name]) return;
      if (kind === "income" ? t.amount <= 0 : t.amount >= 0) return;
      c[name] = (c[name] || 0) + 1;
    });
    var out = Object.keys(c).sort(function (a, b) { return c[b] - c[a]; }).slice(0, n);
    if (out.length < n) {
      M().cats.forEach(function (x) {
        if (out.length >= n || out.indexOf(x.name) !== -1 || NOT_PICKABLE[x.name]) return;
        if ((kind === "income") === (x.group_name === "Income")) out.push(x.name);
      });
    }
    return out;
  }
  function topAccounts(n) {
    var cut = recentCutoff(), c = {};
    M().household.forEach(function (t) { if (t.date >= cut && !M().loanNames[t.account]) c[t.account] = (c[t.account] || 0) + 1; });
    var names = M().accounts.map(function (a) { return a.name; });
    names.sort(function (a, b) { return (c[b] || 0) - (c[a] || 0); });
    return names.slice(0, n);
  }
  function allCategoryNames() {
    var have = {};
    M().cats.forEach(function (c) { have[c.name] = 1; });
    M().household.forEach(function (t) { var c = catOf(t); if (c) have[c] = 1; });
    return Object.keys(have).sort(function (a, b) { return a.localeCompare(b); });
  }
  function account(name) { return M().accounts.concat(M().loans).filter(function (a) { return a.name === name; })[0]; }

  // ---------------------------------------------------------------- network
  function pin() { try { return localStorage.getItem(PIN_KEY) || ""; } catch (e) { return ""; } }
  function apiGet(params) {
    var qs = new URLSearchParams(Object.assign({ pin: pin() }, params));
    return fetch(API + "?" + qs.toString()).then(readJson).then(checkAuth);
  }
  function apiPost(action, payload) {
    return fetch(API, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },   // no CORS preflight against Apps Script
      body: JSON.stringify(Object.assign({ action: action, pin: pin() }, payload))
    }).then(readJson).then(checkAuth);
  }
  // Google occasionally answers with an HTML error page instead of data (for
  // a few seconds after a deploy, or a brief hiccup on their side). Flag it so
  // callers retry quietly instead of showing "Unexpected token '<'".
  function readJson(r) {
    return r.text().then(function (txt) {
      try { return JSON.parse(txt); }
      catch (e) { var err = new Error("Google didn't answer properly"); err.transient = true; throw err; }
    });
  }
  function checkAuth(data) {
    if (data && (data.error === "unauthorized" || data.error === "pin_not_configured")) {
      if (data.error === "unauthorized") { try { localStorage.removeItem(PIN_KEY); } catch (e) {} }
      var err = new Error(data.error); err.auth = true; throw err;
    }
    return data;
  }

  function refresh(quiet, attempt) {
    attempt = attempt || 0;
    if (!API || !pin()) return;
    if (sync.refreshing) return;
    sync.refreshing = true; paintSync();
    var startFlushes = sync.flushes;
    apiGet({ action: "bootstrap", txns: 1 }).then(function (d) {
      sync.refreshing = false;
      if (d.error) throw new Error(d.error);
      if (!d.transactions) throw new Error("The Google side is older than this app. Run deploy.sh.");
      // A change was sent while this was loading: the result may predate it.
      if (sync.flushes !== startFlushes) { refresh(true); return; }
      D = { accounts: d.accounts, categories: d.categories || [], investments: d.investments || [], loans: d.loans || [], transactions: d.transactions, payables: d.payables, at: Date.now() };
      save(CACHE_KEY, D); memo = null;
      sync.offline = false; sync.error = null; sync.loaded = true;
      render();
    }).catch(function (err) {
      sync.refreshing = false;
      if (err.auth) {
        if (err.message === "pin_not_configured") sync.fatal = "The PIN isn't set up on the Google side (Script Properties → ACCESS_PIN).";
        render(); return;
      }
      if (err.transient && attempt < 2) { setTimeout(function () { refresh(quiet, attempt + 1); }, attempt ? 5000 : 2000); paintSync(); return; }
      if (err instanceof TypeError) sync.offline = true; else sync.error = err.message;
      if (!D) render(); else paintSync();
      if (!quiet && err.message && !(err instanceof TypeError)) toast("Couldn't refresh: " + err.message);
    });
  }

  var flushTimer = null;
  function scheduleFlush(ms) { clearTimeout(flushTimer); flushTimer = setTimeout(flush, ms); }
  function flush() {
    if (sync.busy || !Q.length || !pin()) { paintSync(); return; }
    var op = Q[0];
    var wait = op.readyAt - Date.now();
    if (wait > 0) { scheduleFlush(wait + 50); paintSync(); return; }
    sync.busy = true; op.inflight = true; saveQ(); paintSync();
    apiPost(op.action, Object.assign({ client_ref: op.ref }, op.payload)).then(function (res) {
      sync.busy = false; op.inflight = false;
      if (res && res.error === "busy, try again") { saveQ(); scheduleFlush(3000); return; }
      Q.shift(); sync.flushes++; sync.offline = false;
      if (res && res.error) { toast("Couldn't save to the Sheet: " + res.error); }
      else if (op.action === "delete_transaction") shiftAfterDelete(op.payload.account, op.payload.id);
      else if (op.action === "mark_payable" && D && D.payables && D.payables.items) {
        D.payables.items.forEach(function (p) { if (p.name === op.payload.name) p.marked = op.payload.date; });
        save(CACHE_KEY, D);
      }
      saveQ();
      if (Q.length) flush(); else { render(); refresh(true); }
    }).catch(function (err) {
      sync.busy = false; op.inflight = false; saveQ();
      if (err.auth) { render(); return; }
      // Safe to resend: the client_ref stops a duplicate row if it did go through.
      if (err.transient) { paintSync(); scheduleFlush(3000); return; }
      sync.offline = true; paintSync();
      scheduleFlush(15000);
    });
  }
  // The Sheet closes the gap after a delete, so every later row in that
  // account moves up by one. Mirror that locally and in queued changes.
  function shiftAfterDelete(accountName, rowId) {
    if (D && D.transactions) {
      D.transactions = D.transactions.filter(function (t) { return !(t.account === accountName && t.id === rowId); });
      D.transactions.forEach(function (t) { if (t.account === accountName && typeof t.id === "number" && t.id > rowId) t.id--; });
      save(CACHE_KEY, D);
    }
    Q.forEach(function (o) { if (o.payload.account === accountName && typeof o.payload.id === "number" && o.payload.id > rowId) o.payload.id--; });
    memo = null;
  }
  function enqueue(action, payload, undoLabel) {
    var op = { ref: uid(), action: action, payload: payload, readyAt: Date.now() + UNDO_MS };
    Q.push(op); saveQ();
    scheduleFlush(UNDO_MS + 50);
    if (undoLabel) toast(undoLabel, "Undo", function () { undo(op.ref); });
    return op;
  }
  function undo(ref) {
    var i = -1;
    Q.forEach(function (o, k) { if (o.ref === ref) i = k; });
    if (i === -1 || Q[i].inflight) { toast("Already saved to the Sheet"); return; }
    Q.splice(i, 1); saveQ(); render(); toast("Undone");
  }
  window.addEventListener("online", function () { sync.offline = false; flush(); refresh(true); });
  document.addEventListener("visibilitychange", function () { if (!document.hidden) { flush(); refresh(true); } });

  // ---------------------------------------------------------------- toast
  var toastTimer = null;
  function toast(msg, actionLabel, onAction) {
    var el = document.getElementById("toast");
    el.innerHTML = "<span>" + esc(msg) + "</span>" + (actionLabel ? '<button type="button" id="toast-act">' + esc(actionLabel) + "</button>" : "");
    el.hidden = false;
    if (actionLabel) document.getElementById("toast-act").onclick = function () { el.hidden = true; onAction(); };
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, actionLabel ? UNDO_MS : 2200);
  }

  // ---------------------------------------------------------------- routing
  function parseRoute() {
    var h = location.hash.replace(/^#\/?/, "");
    var q = {}, qi = h.indexOf("?");
    if (qi !== -1) { new URLSearchParams(h.slice(qi + 1)).forEach(function (v, k) { q[k] = v; }); h = h.slice(0, qi); }
    var parts = h.split("/").map(decodeURIComponent);
    return { name: parts[0] || "home", arg: parts[1], arg2: parts[2], q: q };
  }
  function go(hash) { location.hash = hash; }
  window.addEventListener("hashchange", function () { inApp = true; closeSheet(); ui.add = null; render(); window.scrollTo(0, 0); });

  function render() {
    var view = document.getElementById("view");
    var nav = document.getElementById("nav");
    if (!API) { view.innerHTML = '<div class="loading">config.js is missing the Apps Script URL.</div>'; return; }
    if (!pin()) { nav.hidden = true; view.innerHTML = pinView(); bindPin(); return; }
    if (!D) {
      nav.hidden = true;
      if (sync.fatal) { view.innerHTML = '<div class="loading">' + esc(sync.fatal) + '</div>'; return; }
      if (sync.offline || sync.error) { view.innerHTML = '<div class="loading">Couldn\'t load your data' + (sync.offline ? " — no connection." : ": " + esc(sync.error)) + '<br><br><button type="button" class="btn small" data-act="refresh">Try again</button></div>'; return; }
      view.innerHTML = '<div class="loading">Loading your data for the first time…</div>';
      if (!sync.refreshing) refresh();
      return;
    }
    var r = parseRoute();
    var screens = { home: homeView, entries: entriesView, spending: spendingView, emis: emisView, cat: categoryView, fix: fixView, bills: billsView, accounts: accountsView, acct: accountView, reconcile: reconcileView, add: addView, edit: addView };
    var fn = screens[r.name] || homeView;
    var tab = { home: "home", entries: "home", spending: "spending", emis: "spending", cat: "spending", fix: "spending", bills: "bills", accounts: "accounts", acct: "accounts", reconcile: "home" }[r.name];
    nav.hidden = r.name === "add" || r.name === "edit";
    document.body.classList.toggle("adding", nav.hidden);
    Array.prototype.forEach.call(nav.querySelectorAll("a"), function (a) { a.classList.toggle("on", a.dataset.tab === tab); });
    view.innerHTML = fn(r);
    paintSync();
  }

  function paintSync() {
    var el = document.getElementById("sync");
    if (!el) return;
    var n = Q.length;
    var cls = "sync", txt = "Synced";
    if (sync.offline && n) { cls += " wait"; txt = "Offline · " + n + " waiting"; }
    else if (sync.offline) { cls += " wait"; txt = "Offline"; }
    else if (n) { cls += " busy"; txt = "Saving " + n + "…"; }
    else if (sync.refreshing) { cls += " busy"; txt = "Updating…"; }
    else if (sync.error) { cls += " wait"; txt = "Tap to retry"; }
    el.className = cls; el.innerHTML = "<i></i>" + esc(txt);
  }

  // ---------------------------------------------------------------- PIN
  function pinView() {
    return '<form class="pin" id="pin-form"><h1>Family Expenses</h1><p class="muted">Enter the access PIN once on this phone.</p>' +
      '<input id="pin-input" type="password" autocomplete="current-password" aria-label="Access PIN" placeholder="PIN" required>' +
      '<button class="btn" type="submit">Continue</button></form>';
  }
  function bindPin() {
    var f = document.getElementById("pin-form");
    f.onsubmit = function (e) {
      e.preventDefault();
      var v = document.getElementById("pin-input").value.trim();
      if (!v) return;
      try { localStorage.setItem(PIN_KEY, v); } catch (err) {}
      render(); refresh(); flush();
    };
  }

  // ---------------------------------------------------------------- home
  // Money that can be spent today: bank accounts, cash and wallets. Left out
  // and listed separately: the Floating Fund (already invested) and accounts
  // in the Business group.
  function liquidStats() {
    var o = { bank: 0, wallet: 0, left: [] };
    M().accounts.forEach(function (a) {
      if (a.type === "card") return;
      if (/^floating fund$/i.test(String(a.name).trim()) || a.bucket === "Business") { if (Math.abs(a.balance) >= 1) o.left.push(a); return; }
      o[a.type === "wallet" ? "wallet" : "bank"] += a.balance;
    });
    o.total = o.bank + o.wallet;
    return o;
  }
  function homeView() {
    var m = M(), ym = curYm(), st = spentStats(ym), h = health();
    var liquid = P.homeBalance !== "net", lq = liquidStats();
    var heroBtn = function (v, label, on) { return '<button type="button" data-act="homebalance" data-v="' + v + '" class="' + (on ? "on" : "") + '" aria-pressed="' + on + '">' + label + "</button>"; };
    var now = new Date();
    var dateLine = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][now.getDay()] + ", " + now.getDate() + " " + MONTH_FULL[now.getMonth()];
    var recent = m.household.slice(0, 4).map(function (t) { return txnRow(t, { hideToday: true }); }).join("");
    var todo = h.uncat + h.tbs, mismatch = Math.abs(h.transfer) >= 1;
    var todoText = [todo ? todo + (todo === 1 ? " entry" : " entries") + " to sort out" : "", mismatch ? "transfers don't match" : ""].filter(Boolean).join(", ");
    var tile = function (href, label, v) { return '<a href="' + href + '"><span>' + label + "</span><b>" + (v < -0.5 ? "−₹" : "₹") + fmtK(v) + "</b></a>"; };
    return '' +
      '<div class="greet"><h1 class="h">' + esc(dateLine) + '</h1><button id="sync" class="sync" type="button" data-act="refresh"></button></div>' +

      '<div class="hero"><div class="hero-top"><span class="l">' + (liquid ? "Liquid funds" : "Net worth") + '</span><div class="hero-seg" role="group" aria-label="Balance to show">' +
      heroBtn("liquid", "Liquid", liquid) + heroBtn("net", "Net worth", !liquid) + '</div></div><div class="big num">' + fmt(liquid ? lq.total : m.net) + '</div><div class="tiles">' +
      (liquid
        ? tile("#/accounts?tab=bank", "Bank", lq.bank) + tile("#/accounts?tab=bank", "Cash, wallets", lq.wallet) +
          tile("#/accounts?tab=bank", "Cards", m.cards) + tile("#/accounts?tab=bank", "After cards", lq.total + m.cards)
        : tile("#/accounts?tab=bank", "Bank", m.bank) + tile("#/accounts?tab=inv", "Invested", m.invTotal) +
          tile("#/accounts?tab=bank", "Cards", m.cards) + tile("#/accounts?tab=loans", "Loans", -m.loanTotal)) + "</div>" +
      (liquid && lq.left.length ? '<div class="note">Not counted: ' + lq.left.map(function (a) { return esc(a.name) + " " + fmt(a.balance); }).join(", ") + "</div>" : "") + "</div>" +

      '<a class="card p spent" href="#/spending">' + spentHead(ym, st, true) +
      '<span class="foot"><span>Loan EMIs and investments</span><b class="num">' + fmt(emiStats(ym).paid + st.invest) + "</b></span></a>" +

      (todoText ? '<a class="warnrow" href="' + (h.uncat && !h.tbs && !mismatch ? "#/fix" : "#/reconcile") + '"><span>' + todoText.charAt(0).toUpperCase() + todoText.slice(1) + "</span>Fix ›</a>"
        : '<a class="warnrow calm" href="#/reconcile"><span>Everything is sorted</span>Check a balance ›</a>') +

      '<div class="sect"><h2>Latest entries</h2><a href="#/entries">All entries ›</a></div>' +
      '<div class="card list">' + (recent || '<div class="empty">No entries yet</div>') + "</div>";
  }

  // opts: hideCat / hideDay drop what the surrounding screen already says; hideToday drops only "Today".
  function txnRow(t, opts) {
    opts = opts || {};
    var day = opts.hideDay || (opts.hideToday && t.date === todayIso()) ? "" : relDay(t.date);
    var sub = [opts.hideCat ? "" : catOf(t), t.account, day].filter(Boolean).join(", ");
    return '<button type="button" class="row" data-act="edit" data-acc="' + esc(t.account) + '" data-id="' + esc(t.id) + '">' +
      '<span class="grow"><span class="t">' + esc(t.details || catOf(t)) + '</span><span class="s">' + esc(sub) + "</span></span>" +
      '<span class="amt' + (t.amount > 0 ? " pos" : "") + '">' + fmtOut(t.amount) + (t.pending ? '<small class="pending">Waiting to sync</small>' : "") + "</span></button>";
  }
  // Entries under a heading per day, with that day's total. Expects newest first.
  function dayGroups(list, opts) {
    var groups = [];
    list.forEach(function (t) {
      var g = groups[groups.length - 1];
      if (!g || g.date !== t.date) groups.push(g = { date: t.date, rows: [], sum: 0 });
      g.rows.push(t); g.sum += t.amount;
    });
    return groups.map(function (g) {
      var year = g.date && g.date.slice(0, 4) !== todayIso().slice(0, 4) ? " " + g.date.slice(0, 4) : "";
      return '<div class="dayh"><span>' + (relDay(g.date) + year || "No date") + "</span><span>" + fmtOut(g.sum) + '</span></div><div class="card list">' +
        g.rows.map(function (t) { return txnRow(t, Object.assign({ hideDay: true }, opts)); }).join("") + "</div>";
    }).join("");
  }

  // ---------------------------------------------------------------- all entries
  function entriesView() {
    var all = M().household, shown = all.slice(0, ui.entriesShown);
    // Finish the last day shown, so its total is right.
    while (shown.length && shown.length < all.length && all[shown.length].date === shown[shown.length - 1].date) shown.push(all[shown.length]);
    return '<div class="pad" style="padding-top:8px"><a class="back" href="#/home">' + icon("back") + "Home</a></div>" +
      '<div style="padding:0 20px"><h1 style="margin:0;font-size:24px">All entries</h1></div>' +
      (dayGroups(shown) || '<div class="empty">No entries yet</div>') +
      (shown.length < all.length ? '<button type="button" class="more-btn" data-act="moreentries">Show older entries</button>' : "");
  }

  // ---------------------------------------------------------------- spending
  // The everyday total against the monthly limit. Shared by Home and Spent.
  function spentHead(ym, st, brief) {
    var now = ym === curYm(), days = daysIn(ym), day = now ? +todayIso().slice(8, 10) : days;
    var lim = limits().total, spent = st.everyday, left = lim - spent, gap = lim * day / days - spent;
    var mon = ymShort(ym), over = left < 0, line;
    if (over) line = "<b class=\"over\">" + fmt(-left) + " over the limit.</b>";
    else if (now) line = "<b" + (gap < 0 ? ' class="over"' : "") + ">" + fmt(Math.abs(gap)) + (gap < 0 ? " above pace." : " below pace.") + "</b>";
    else line = "<b>" + fmt(left) + " under the limit.</b>";
    if (!brief && now) {
      line += " The mark shows where day " + day + " should be.";
      if (!over && days > day) line += " You have " + fmt(left) + " for the next " + (days - day === 1 ? "day." : days - day + " days.");
    }
    if (!brief && !now) line += " " + MONTH_FULL[+addYm(ym, -1).slice(5, 7) - 1] + " was " + fmt(spentStats(addYm(ym, -1)).everyday) + ".";
    var cmp = "";
    if (!brief && now) {
      var p = addYm(ym, -1), upto = Math.min(day, daysIn(p)), was = spentStats(p, upto).everyday, d = Math.round(spent - was);
      if (was) cmp = '<span class="foot">' + (d ? fmt(Math.abs(d)) + (d < 0 ? " less than " : " more than ") : "Same as ") + (upto > 1 ? "1 to " : "") + upto + " " + ymShort(p) + "</span>";
    }
    return '<span class="muted" style="font-size:14px">Everyday spending, ' + (now ? (day > 1 ? "1 to " : "") + day + " " + mon : "full month") + "</span>" +
      '<span class="fig"><span class="num" style="font-size:' + (brief ? 30 : 38) + 'px">' + fmt(spent) + '</span><span class="muted">of ' + fmt(lim) + "</span></span>" +
      '<span class="pace"><span class="bar"><i class="' + (over ? "over" : "") + '" style="width:' + Math.max(0, Math.min(100, spent / lim * 100)) + '%"></i></span>' + (now ? '<i class="mark" style="left:' + (day / days * 100) + '%"></i>' : "") + "</span>" +
      '<span class="line">' + line + "</span>" + cmp;
  }

  function spendingView() {
    var cur = curYm(), ym = ui.spendYm || cur, now = ym === cur;
    var end = ym > addYm(cur, -6) ? cur : addYm(ym, 5);
    var months = []; for (var i = 5; i >= 0; i--) months.push(addYm(end, -i));
    var totals = months.map(function (x) { return Math.max(0, spentStats(x).everyday); });
    var st = spentStats(ym), emi = emiStats(ym), lim = limits(), h = health();
    var max = Math.max.apply(null, totals.concat([lim.total])), BH = 78;

    var warn = "", quiet = now ? quietAccounts() : [];
    if (quiet.length) warn += '<a class="warnrow" href="#/acct/' + encodeURIComponent(quiet[0].name) + '"><span>' + esc(quiet[0].name) + " has no entries after " + dayMon(quiet[0].last) + (quiet.length > 1 ? ", and " + (quiet.length - 1) + " more " + (quiet.length === 2 ? "account is" : "accounts are") + " behind" : "") + ", so this may be low</span>Check ›</a>";
    if (Math.abs(st.transfer) >= 1) warn += '<a class="warnrow" href="#/reconcile"><span>' + fmt(Math.abs(st.transfer)) + " of transfers have no matching entry</span>Check ›</a>";
    if (h.uncat) warn += '<a class="warnrow" href="#/fix"><span>' + h.uncat + (h.uncat === 1 ? " entry" : " entries") + " without a category</span>Fix ›</a>";

    var used = {}, limSum = 0;
    var rows = BUCKETS.map(function (b) {
      b.cats.forEach(function (c) { used[c] = 1; });
      limSum += lim[b.key];
      return bucketRow(b.key, b.name, b.cats, st.cats, lim[b.key], ym);
    });
    var rest = Object.keys(st.cats).filter(function (c) { return !used[c]; });
    rows.push(bucketRow("rest", "Everything else", rest, st.cats, Math.max(0, lim.total - limSum), ym));

    var emiSub = "";
    if (now && emi.due.length) emiSub = esc(emi.due[0].name) + " " + fmt(emi.due[0].amount) + (emi.due[0].day >= +todayIso().slice(8, 10) ? " is due on " + emi.due[0].day + " " + ymShort(ym) : " isn't entered yet") + (emi.due.length > 1 ? ", and " + (emi.due.length - 1) + " more" : "");
    else if (emi.interest) emiSub = fmt(emi.interest) + " of this was interest";
    else if (!emi.paid) emiSub = "Nothing this month";
    var apart = sepRow("#/emis?ym=" + ym, "Loan EMIs", emiSub, emi.paid) +
      sepRow(catLink(ym, "invest", "Investment"), "Investments", st.invest ? "" : "Nothing this month", st.invest) +
      sepRow(catLink(ym, "insurance", "Insurance"), "Insurance", st.insurance ? "" : "Nothing this month", st.insurance) +
      openRow("oneoff", "Travel and one-offs", st.oneoff, ym);

    return '<div class="head"><h1>Spent</h1><button type="button" class="pill-btn" data-act="allcats">' + icon("search") + "All categories</button></div>" +
      '<div class="mswitch"><button type="button" data-act="month" data-d="-1" aria-label="Previous month">‹</button><b>' + ymLong(ym) + '</b><button type="button" data-act="month" data-d="1" aria-label="Next month"' + (now ? " disabled" : "") + ">›</button></div>" +
      '<div class="card p spent">' + spentHead(ym, st) + "</div>" + warn +
      '<div class="sect"><h2>Everyday</h2><button type="button" data-act="limits">Change limits</button></div><div class="card list">' + rows.join("") + "</div>" +
      '<div class="sect"><h2>Paid separately</h2><span class="muted" style="font-size:13px">not in the ' + fmt(st.everyday) + '</span></div><div class="card list">' + apart + "</div>" +
      '<div class="card p" style="margin-top:12px"><div class="chart-h"><span>Everyday, last 6 months</span><span>line = ' + fmt(lim.total) + ' limit</span></div><div class="bars limited">' + months.map(function (x, k) {
        return '<button type="button" data-act="pickmonth" data-ym="' + x + '" class="' + (x === ym ? "on" : "") + '" aria-label="' + ymLong(x) + ", " + fmt(totals[k]) + '"><span class="v">' + fmtK(totals[k]) + '</span><span class="b" style="height:' + Math.round(totals[k] / max * BH) + 'px"></span><span class="m">' + ymShort(x) + "</span></button>";
      }).join("") + '<i class="limit" style="bottom:' + (24 + Math.round(lim.total / max * BH)) + 'px"></i></div></div>' +
      (st.income.length ? '<div class="card list" style="margin-top:12px">' + openRow("income", "Money in", st.income, ym) + "</div>" : "");
  }
  function catHref(c, ym) { return "#/cat/" + encodeURIComponent(c) + "?ym=" + ym; }
  // The category of this kind with entries in the month, or the usual one.
  function catLink(ym, kind, usual) {
    var t = M().household.filter(function (x) { return ymOf(x.date) === ym && kindOf(catOf(x)) === kind; })[0];
    return catHref(t ? catOf(t) : usual, ym);
  }
  function sepRow(href, name, sub, v) {
    return '<a class="row" href="' + href + '"><span class="grow"><span class="t">' + name + "</span>" + (sub ? '<span class="s wrap">' + sub + "</span>" : "") + '</span><span class="amt">' + fmt(v) + '</span><span class="chev">›</span></a>';
  }
  // A row that opens to show the categories inside it.
  function openRow(key, name, list, ym) {
    if (!list.length) return "";
    var open = ui.spendOpen[key];
    return '<div><button type="button" class="row" data-act="spendopen" data-key="' + key + '" aria-expanded="' + !!open + '"><span class="grow"><span class="t">' + name + '</span><span class="s">' + esc(list.map(function (x) { return x.name; }).join(", ")) + '</span></span><span class="amt' + (key === "income" ? " pos" : "") + '">' + fmt(total(list)) + '</span><span class="chev">' + (open ? "▾" : "▸") + "</span></button>" + (open ? subRows(list, ym, key === "income" ? "Total money in" : "Total") : "") + "</div>";
  }
  // With a label, the list ends in its subtotal.
  function subRows(list, ym, label) {
    return '<div class="subs">' + list.map(function (x) { return '<a href="' + catHref(x.name, ym) + '"><span>' + esc(x.name) + '</span><b class="num">' + fmt(x.v) + "</b></a>"; }).join("") + (label ? '<div class="subtotal"><span>' + label + '</span><b class="num">' + fmt(total(list)) + "</b></div>" : "") + "</div>";
  }
  function bucketRow(key, name, cats, by, lim, ym) {
    var list = cats.map(function (c) { return { name: c, v: by[c] || 0 }; }).filter(function (x) { return cats.length === 1 || Math.abs(x.v) >= 0.5; }).sort(byValue);
    var v = total(list), over = Math.round(v) > lim, open = ui.spendOpen[key];
    var body = '<span class="top"><span class="n">' + name + '</span><span class="a">' + fmt(v) + '</span><span class="dl' + (over ? " over" : "") + '">' + (over ? fmt(v - lim) + " over " : "of ") + fmt(lim) + "</span></span>" +
      '<span class="bar thin"><i class="' + (over ? "over" : "") + '" style="width:' + (v <= 0 ? 0 : lim ? Math.max(2, Math.min(100, v / lim * 100)) : 100) + '%"></i></span>';
    if (cats.length === 1) return '<a class="catrow" href="' + catHref(cats[0], ym) + '">' + body + "</a>";
    return '<div><button type="button" class="catrow" data-act="spendopen" data-key="' + key + '" aria-expanded="' + !!open + '">' + body + "</button>" + (open ? subRows(list, ym) || "" : "") + "</div>";
  }

  // ---------------------------------------------------------------- loan EMIs
  function emisView(r) {
    var ym = r.q.ym || ui.spendYm || curYm(), e = emiStats(ym);
    var split = function (i, p, u) { return '<span class="split">' + (i > 0 ? '<i class="int" style="flex:' + i + '"></i>' : "") + (p > 0 ? '<i class="pri" style="flex:' + p + '"></i>' : "") + (u > 0 ? '<i style="flex:' + u + '"></i>' : "") + "</span>"; };
    var rows = e.loans.map(function (l) {
      var pr = l.paid - l.interest;
      return '<a class="catrow" href="#/acct/' + encodeURIComponent(l.name) + '"><span class="top"><span class="n">' + esc(l.name) + '</span><span class="a">' + fmt(l.paid) + "</span></span>" +
        (l.interest ? split(l.interest, pr, 0) + '<span class="ends"><span>Interest ' + fmt(l.interest) + "</span><span>Principal " + fmt(pr) + "</span></span>"
          : split(0, 0, 1) + '<span class="ends"><span>Interest isn\'t entered yet</span></span>') + "</a>";
    }).join("");
    var due = e.due.map(function (d) { return '<div class="row"><span class="grow"><span class="t">' + esc(d.name) + '</span><span class="s">Last month: ' + d.day + " " + ymShort(addYm(ym, -1)) + '</span></span><span class="amt muted">' + fmt(d.amount) + "</span></div>"; }).join("");
    return '<div class="pad" style="padding-top:8px"><a class="back" href="#/spending">' + icon("back") + "Spent</a></div>" +
      '<div style="padding:0 20px"><h1 style="margin:0;font-size:26px">Loan EMIs</h1><div class="muted" style="font-size:14px">' + ymLong(ym) + "</div></div>" +
      '<div class="card p spent"><span class="num" style="font-size:38px;font-weight:700">' + fmt(e.paid) + "</span>" + (e.paid ? split(e.interest, e.principal, e.unknown) : "") +
      '<div class="halves"><div><span>Interest, gone for good</span><b class="num over">' + fmt(e.interest) + '</b></div><div><span>Principal, clears debt</span><b class="num" style="color:var(--accent)">' + fmt(e.principal) + "</b></div></div>" +
      (e.unknown ? '<span class="foot">Interest isn\'t entered yet for ' + fmt(e.unknown) + " of these payments.</span>" : "") + "</div>" +
      (rows ? '<div class="sect"><h2>By loan</h2></div><div class="card list">' + rows + "</div>" : '<div class="empty">No loan payments in ' + ymLong(ym) + "</div>") +
      (due ? '<div class="sect"><h2>Not entered yet</h2></div><div class="card list">' + due + "</div>" : "");
  }

  function limitsSheet() {
    var lim = limits();
    return formSheet("Monthly limits", inp("lim-total", "All everyday spending (₹)", lim.total, "number") +
      BUCKETS.map(function (b) { return inp("lim-" + b.key, b.name + " (₹)", lim[b.key], "number"); }).join("") +
      '<span class="muted" style="font-size:13px">Whatever is left goes to Everything else.</span>', "savelimits", "", "Limits are kept on this phone only.");
  }

  function allCatsSheet(filter) {
    var ym = curYm(), st = monthStats(ym), f = (filter || "").toLowerCase();
    var last = {};
    M().household.forEach(function (t) { var c = catOf(t); if (!last[c] || t.date > last[c].date) last[c] = t; });
    var names = allCategoryNames().filter(function (n) { return !f || n.toLowerCase().indexOf(f) !== -1; });
    var rows = names.map(function (n) {
      var v = st.by[n];
      var sub = v ? "This month" : last[n] ? "Nothing this month · last " + dayMon(last[n].date) : "Never used";
      return '<a class="row" href="#/cat/' + encodeURIComponent(n) + '"><span class="grow"><span class="t">' + esc(n) + '</span><span class="s">' + esc(sub) + '</span></span><span class="amt' + (v ? "" : " muted") + '">' + (v ? "₹" + inr(v) : "—") + '</span><span class="chev">›</span></a>';
    }).join("");
    return '<div class="sheet"><div class="sheet-h"><b>All categories</b><button type="button" class="icon-btn" data-act="closesheet" aria-label="Close">' + icon("close") + "</button></div>" +
      '<div class="sheet-body"><input class="search" id="cat-search" type="search" placeholder="Search categories" aria-label="Search categories" value="' + esc(filter || "") + '">' +
      '<span class="muted" style="font-size:13px">Includes categories with nothing this month. Tap one for its month-by-month view.</span>' +
      '<div class="plain-list" id="cat-list">' + (rows || '<div class="empty">No match</div>') + "</div></div></div>";
  }

  // ---------------------------------------------------------------- category detail
  function categoryView(r) {
    var name = r.arg || "";
    var all = M().household.filter(function (t) { return catOf(t) === name; });
    var cur = curYm();
    var ym = r.q.ym || ui.catYm;
    if (!ym) { ym = cur; if (!all.some(function (t) { return ymOf(t.date) === cur; }) && all.length) ym = ymOf(all[0].date); }
    var end = ym > addYm(cur, -6) ? cur : addYm(ym, 5);
    var months = []; for (var i = 5; i >= 0; i--) months.push(addYm(end, -i));
    // Signed net per month: money in (+) rises above the zero line, money out (−) hangs below it.
    var vals = months.map(function (x) { return all.filter(function (t) { return ymOf(t.date) === x; }).reduce(function (s, t) { return s + t.amount; }, 0); });
    var maxPos = Math.max.apply(null, vals.concat([0])), maxNeg = -Math.min.apply(null, vals.concat([0]));
    var span = (maxPos + maxNeg) || 1, CH = 64;
    var upH = Math.round(CH * maxPos / span), downH = CH - upH;
    var list = all.filter(function (t) { return ymOf(t.date) === ym; });
    var net = list.reduce(function (s, t) { return s + t.amount; }, 0);
    var rows;
    if (ui.catSum) {
      var g = {}, order = [];
      list.forEach(function (t) { var k = (t.details || "").trim().toLowerCase() || "(no detail)"; if (!g[k]) { g[k] = { d: (t.details || "").trim() || "(no detail)", n: 0, a: 0 }; order.push(k); } g[k].n++; g[k].a += t.amount; });
      rows = order.map(function (k) { return g[k]; }).sort(function (a, b) { return Math.abs(b.a) - Math.abs(a.a); }).map(function (x) {
        return '<div class="row"><span class="grow"><span class="t">' + esc(x.d) + '</span><span class="s">' + x.n + (x.n === 1 ? " entry" : " entries") + '</span></span><span class="amt' + (x.a > 0 ? " pos" : "") + '">' + fmtOut(x.a) + "</span></div>";
      }).join("");
    } else {
      rows = list.slice().sort(function (a, b) { return Math.abs(b.amount) - Math.abs(a.amount); }).map(function (t) { return txnRow(t, { hideCat: true }); }).join("");
    }
    var mixed = maxPos > 0.5 && maxNeg > 0.5, big = Math.max(maxPos, maxNeg, 1);
    // Money only ever goes one way in most categories: plain calm bars. A
    // category with months both ways keeps the chart with a zero line.
    var chart = mixed ? '<div class="dbars">' + months.map(function (x, k) {
        var v = vals[k], on = x === ym, h = v > 0 ? Math.round(CH * v / span) : Math.round(CH * -v / span);
        var lbl = Math.abs(v) < 0.5 ? "—" : (v > 0 ? "+" : "−") + fmtK(v);
        return '<button type="button" data-act="catmonth" data-ym="' + x + '" class="' + (on ? "on" : "") + '" aria-label="' + ymLong(x) + ", " + fmtSigned(v) + '">' +
          '<span class="v ' + (v > 0 ? "pos" : v < 0 ? "negv" : "") + '">' + lbl + "</span>" +
          '<span class="up" style="height:' + upH + 'px">' + (v > 0 ? '<i class="in" style="height:' + Math.max(2, h) + 'px"></i>' : "") + "</span>" +
          '<span class="zero"></span>' +
          '<span class="down" style="height:' + downH + 'px">' + (v < 0 ? '<i class="out" style="height:' + Math.max(2, h) + 'px"></i>' : "") + "</span>" +
          '<span class="m">' + ymShort(x) + "</span></button>";
      }).join("") + "</div>" +
      '<div class="legend"><span><i class="in"></i>Money in</span><span><i class="out"></i>Money out</span></div>'
      : '<div class="bars">' + months.map(function (x, k) {
        return '<button type="button" data-act="catmonth" data-ym="' + x + '" class="' + (x === ym ? "on" : "") + '" aria-label="' + ymLong(x) + ", " + fmtOut(vals[k]) + '"><span class="v">' + fmtK1(vals[k]) + '</span><span class="b" style="height:' + Math.round(Math.abs(vals[k]) / big * 64) + 'px"></span><span class="m">' + ymShort(x) + "</span></button>";
      }).join("") + "</div>";
    var by = ui.catSum ? "sum" : ui.catSort;
    var none = '<div class="card list" style="margin-top:12px"><div class="empty">Nothing in ' + ymLong(ym) + "</div></div>";
    return '' +
      '<div class="pad" style="padding-top:8px"><a class="back" href="#/spending">' + icon("back") + "Spent</a></div>" +
      '<div style="padding:0 20px"><h1 style="margin:0;font-size:24px">' + esc(name) + '</h1><div style="display:flex;align-items:baseline;flex-wrap:wrap;gap:0 8px"><b class="num' + (net > 0 ? " pos" : "") + '" style="font-size:30px">' + fmtOut(net) + '</b><span class="muted" style="font-size:14px">' + ymLong(ym) + ", " + list.length + (list.length === 1 ? " entry" : " entries") + "</span></div></div>" +
      '<div class="card p" style="margin-top:12px;display:flex;flex-direction:column;gap:10px">' + chart + "</div>" +
      '<div class="pad" style="margin-top:12px"><div class="seg">' + [["date", "By date"], ["value", "By amount"], ["sum", "By name"]].map(function (o) {
        return '<button type="button" data-act="catsort" data-s="' + o[0] + '" class="' + (by === o[0] ? "on" : "") + '">' + o[1] + "</button>";
      }).join("") + "</div></div>" +
      (!list.length ? none : by === "date" ? dayGroups(list, { hideCat: true }) : '<div class="card list" style="margin-top:12px">' + rows + "</div>");
  }

  // ---------------------------------------------------------------- fix categories
  function fixView() {
    var list = M().household.filter(isUncat);
    if (!ui.fixOpen && list[0]) ui.fixOpen = list[0].account + "#" + list[0].id;
    var choices = topCategories("spend", 8);
    var rows = list.map(function (t) {
      var key = t.account + "#" + t.id, open = ui.fixOpen === key;
      return '<div><button type="button" class="row" data-act="fixopen" data-key="' + esc(key) + '"><span class="grow"><span class="t">' + esc(t.details || "(no detail)") + '</span><span class="s">' + esc(dayMon(t.date) + " · " + t.account) + '</span></span><span class="amt">' + fmtSigned(t.amount) + (t.pending ? '<small class="pending">Waiting to sync</small>' : "") + "</span></button>" +
        (open ? '<div class="chips" style="padding:4px 14px 14px">' + choices.map(function (c) { return '<button type="button" class="chip" data-act="fixpick" data-acc="' + esc(t.account) + '" data-id="' + esc(t.id) + '" data-cat="' + esc(c) + '">' + esc(c) + "</button>"; }).join("") +
          '<button type="button" class="chip more" data-act="catpicker" data-for="fix" data-acc="' + esc(t.account) + '" data-id="' + esc(t.id) + '">All…</button></div>' : "") + "</div>";
    }).join("");
    return '' +
      '<div class="pad" style="padding-top:12px;display:flex;justify-content:space-between"><a class="back" href="#/spending">' + icon("back") + 'Back</a><a class="back" href="#/home" style="font-weight:700">Done</a></div>' +
      '<div style="padding:4px 20px 0"><h1 style="margin:0;font-size:24px">Without a category</h1><div class="muted" style="font-size:14px">' + (list.length ? list.length + " left · tap an entry, then a category" : "All sorted") + "</div></div>" +
      '<div class="card list" style="margin-top:14px">' + (rows || '<div class="empty">Nothing to fix</div>') + "</div>";
  }

  // ---------------------------------------------------------------- bills
  // What has to be paid in a month. Follows the same rules as the formulas in
  // the sheet's Payables tab, so both say the same thing: change them together.
  var BILL_GROUPS = [["Card", "Credit cards"], ["EMI", "Loan EMIs"], ["Household", "Household"], ["Subscription", "Subscriptions"], ["Savings", "Savings"], ["Yearly", "Yearly"]];
  var UNPAID = { "Due soon": 1, "Upcoming": 1, "Not found": 1, "Awaiting data": 1, "Part paid": 1 };
  function addDays(iso, n) { return new Date(Date.parse(iso) + n * 864e5).toISOString().slice(0, 10); }
  function daysBetween(a, b) { return Math.round((Date.parse(b) - Date.parse(a)) / 864e5); }
  function dayIn(ym, day) { return ym + "-" + pad(Math.min(day, daysIn(ym))); }

  function payable(p, ym) {
    if (p.due_months && p.due_months.toLowerCase().indexOf(ymShort(ym).toLowerCase()) === -1) return null;
    var x = { p: p, amount: null, paid: 0, paidOn: "", check: "" };
    var bills = D.payables.bills.filter(function (b) { return b.name === p.name && ymOf(b.due) === ym; });
    var usualDue = dayIn(ym, p.due_day), card = p.amount_type === "Card bill", varies = p.amount_type === "Varies";
    x.due = bills.length ? bills.map(function (b) { return b.due; }).sort().pop() : usualDue;
    if (bills.length) x.amount = bills.reduce(function (s, b) { return s + b.amount; }, 0);
    else if (!card) x.amount = p.usual;
    // One month long, starting a few days before the due day, so two months never share a payment.
    x.from = addDays(usualDue, -p.days_early);
    x.to = addDays(dayIn(addYm(ym, 1), +usualDue.slice(8)), -p.days_early - 1);

    var words = null, sum = 0;
    try { words = p.account ? new RegExp(p.words, "i") : null; } catch (e) { /* a mistyped search finds nothing */ }
    M().txns.forEach(function (t) {
      if (!words || t.account !== p.account || t.date < x.from || t.date > x.to) return;
      if (p.money === "in" ? t.amount <= 0 : t.amount >= 0) return;
      if (!words.test((t.details || "") + "|" + (t.category || ""))) return;
      sum += t.amount;
      if (t.date > x.paidOn) x.paidOn = t.date;
    });
    x.paid = Math.abs(sum);

    var marked = p.marked, till = M().lastEntry[p.pay_from], today = todayIso();
    Q.forEach(function (o) { if (o.action === "mark_payable" && o.payload.name === p.name) { marked = o.payload.date; x.pending = true; } });
    x.markedNow = marked;
    if (x.amount === 0) x.status = "Nothing to pay";
    else if (x.paid > 0 && (x.amount === null || varies || x.paid >= x.amount - 1)) x.status = "Paid";
    else if (marked && marked >= x.from && marked <= x.to) { x.status = "Marked paid"; if (!x.paid) x.paidOn = marked; }
    else if (x.paid > 0) x.status = "Part paid";
    else if (card && x.amount === null) x.status = "No bill entered";
    else if (today > x.due) x.status = till && till < x.due ? "Awaiting data" : "Not found";
    else x.status = daysBetween(today, x.due) <= 7 ? "Due soon" : "Upcoming";
    x.done = x.status === "Paid" || x.status === "Marked paid";
    x.left = !UNPAID[x.status] ? 0 : (x.amount || 0) - (x.status === "Part paid" ? x.paid : 0);

    var notes = [];
    if (x.status === "Paid" && x.amount !== null && !varies && x.paid - x.amount > 1) notes.push(fmt(x.paid - x.amount) + " more than expected");
    if (x.status === "Paid" && card && x.amount === null) notes.push("bill not entered, so the amount isn't checked");
    if (x.status === "Part paid") notes.push(fmt(x.amount - x.paid) + " short");
    if (x.paidOn && !varies && p.type !== "Subscription" && daysBetween(x.due, x.paidOn) > 2) notes.push("paid " + daysBetween(x.due, x.paidOn) + " days late");
    if (x.status === "Awaiting data") notes.push(p.pay_from + " has no entries after " + dayMon(till));
    if (x.status === "Not found") notes.push(card ? "no payment on this card yet; it may be inside a combined CRED payment" : "no payment found yet");
    x.check = notes.join(", ");
    return x;
  }
  function payablesOf(ym) { return D.payables.items.map(function (p) { return payable(p, ym); }).filter(Boolean); }

  function billRow(x) {
    var p = x.p, late = x.status === "Not found" || x.status === "Part paid", from = p.pay_from ? ", from " + esc(p.pay_from) : "";
    var sub = x.status === "Nothing to pay" ? "Nothing to pay" :
      x.done ? (x.status === "Paid" ? "Paid " : "Ticked as paid ") + dayMon(x.paidOn) :
      (x.status === "Due soon" && x.due === todayIso() ? "Due today" : "Due " + dayMon(x.due)) + from;
    if (x.check) sub += ". " + esc(x.check.charAt(0).toUpperCase() + x.check.slice(1));
    var amt = x.paid && x.status !== "Part paid" ? fmt(x.paid) : x.amount === null ? '<span class="muted">' + (p.amount_type === "Card bill" ? "No bill yet" : "Not known") + "</span>" : fmt(x.amount);
    var tick = x.status === "Paid" || x.status === "Nothing to pay" ? '<span class="tick on still">' + icon("check") + "</span>" :
      '<button type="button" class="tick' + (x.done ? " on" : "") + '" data-act="tick" data-name="' + esc(p.name) + '" aria-pressed="' + x.done + '" aria-label="' + esc(p.name) + ' paid"><i>' + (x.done ? icon("check") : "") + "</i></button>";
    return '<div class="row bill' + (x.done || x.status === "Nothing to pay" ? " done" : "") + '">' + tick +
      '<button type="button" class="bill-b" data-act="billinfo" data-name="' + esc(p.name) + '"><span class="grow"><span class="t">' + esc(p.name) + '</span><span class="s wrap' + (late ? " over" : "") + '">' + sub + "</span></span>" +
      '<span class="amt">' + amt + (x.pending ? '<small class="pending">Waiting to sync</small>' : "") + "</span></button></div>";
  }

  function billsView() {
    var cur = curYm(), ym = ui.billsYm || cur, head = '<div class="head"><h1>Bills</h1><button id="sync" class="sync" type="button" data-act="refresh"></button></div>';
    var P0 = D.payables;
    if (!P0 || P0.error) {
      // The main app shares this phone's copy of the data and may have saved it without the bills.
      var msg = P0 ? "The Payables tab couldn't be read: " + esc(P0.error) :
        sync.loaded ? "Bills aren't connected yet. Run deploy.sh on the Mac once, then open this tab again." :
        sync.offline || sync.error ? "Couldn't load your bills. Tap the button above to try again." : "Loading your bills…";
      return head + '<div class="empty">' + msg + "</div>";
    }
    var list = payablesOf(ym), left = 0, paid = 0, noBill = 0, real = 0, done = 0, check = 0;
    list.forEach(function (x) {
      left += x.left;
      paid += x.status === "Marked paid" && !x.paid ? x.amount || 0 : x.paid;
      if (x.status === "No bill entered") noBill++;
      else if (x.status !== "Nothing to pay") { real++; if (x.done) done++; }
      if (x.status === "Not found" || x.status === "Awaiting data" || x.status === "Part paid") check++;
    });
    var next = list.filter(function (x) { return x.status === "Due soon" || x.status === "Upcoming"; }).sort(byDue)[0];
    var line = next ? "Next is " + esc(next.p.name) + ", " + (next.due === todayIso() ? "due today" : "due " + dayMon(next.due)) + "." : left ? "" : "Everything with a bill is paid.";
    if (check) line += " " + (check === 1 ? "1 is past its due date with no full payment found." : check + " are past their due date with no full payment found.");
    var groups = BILL_GROUPS.concat(list.some(function (x) { return !BILL_GROUPS.some(function (g) { return g[0] === x.p.type; }); }) ? [[null, "Other"]] : []).map(function (g) {
      var rows = list.filter(function (x) { return g[0] ? x.p.type === g[0] : !BILL_GROUPS.some(function (k) { return k[0] === x.p.type; }); });
      if (!rows.length) return "";
      rows.sort(function (a, b) { return rank(a) - rank(b) || byDue(a, b); });
      var due = rows.reduce(function (s, x) { return s + x.left; }, 0);
      return '<div class="sect"><h2>' + g[1] + '</h2><span class="num muted">' + (due ? fmt(due) + " to pay" : rows.every(function (x) { return rank(x) === 2; }) ? "Paid" : "") + '</span></div><div class="card list">' + rows.map(billRow).join("") + "</div>";
    }).join("");
    return head +
      '<div class="mswitch"><button type="button" data-act="billmonth" data-d="-1" aria-label="Previous month"' + (ym <= addYm(cur, -1) ? " disabled" : "") + '>‹</button><b>' + ymLong(ym) + '</b><button type="button" data-act="billmonth" data-d="1" aria-label="Next month"' + (ym >= addYm(cur, 11) ? " disabled" : "") + ">›</button></div>" +
      '<div class="card p spent"><span class="muted" style="font-size:14px">Still to pay</span><span class="fig"><span class="num" style="font-size:38px">' + fmt(left) + "</span></span>" +
      '<span class="bar"><i style="width:' + (real ? done / real * 100 : 0) + '%"></i></span>' + (line ? '<span class="line">' + line.trim() + "</span>" : "") +
      '<span class="foot"><span>' + done + " of " + real + ' paid</span><b class="num">' + fmt(paid) + "</b></span>" +
      (noBill ? '<span class="muted" style="font-size:13px">' + (noBill === 1 ? "1 card has" : noBill + " cards have") + " no bill entered, so the total leaves " + (noBill === 1 ? "it" : "them") + " out.</span>" : "") + "</div>" +
      (groups || '<div class="empty">Nothing due this month</div>');
  }
  function byDue(a, b) { return a.due < b.due ? -1 : a.due > b.due ? 1 : 0; }
  function rank(x) { return x.done || x.status === "Nothing to pay" ? 2 : x.status === "No bill entered" ? 1 : 0; }
  function findPayable(name, ym) { var p = D.payables.items.filter(function (i) { return i.name === name; })[0]; return p ? payable(p, ym || ui.billsYm || curYm()) : null; }
  // The sheet keeps one tick per payable, so ticking a new month replaces the last one.
  function replacesTick(x) {
    var was = findPayable(x.p.name, addYm(ymOf(x.due), -1));
    return was && was.status === "Marked paid" ? was.markedNow : "";
  }
  function markPaid(x, date) {
    // Changing your mind before the first tap was sent: drop that one, keep only the last.
    Q = Q.filter(function (o) { return o.inflight || o.action !== "mark_payable" || o.payload.name !== x.p.name; });
    enqueue("mark_payable", { name: x.p.name, date: date }, date ? x.p.name + " ticked as paid" : x.p.name + " unticked");
    render();
  }
  function billSheet(x) {
    var p = x.p, today = todayIso(), old = replacesTick(x), early = today < x.from;
    var kv = function (k, v) { return v ? '<div class="row"><span class="grow s">' + k + '</span><span class="amt">' + v + "</span></div>" : ""; };
    var info = '<div class="plain-list">' + kv("Due", dayMon(x.due)) + kv(p.amount_type === "Card bill" ? "Bill" : "Amount", x.amount === null ? "Not entered" : fmt(x.amount)) + kv("Pay from", esc(p.pay_from)) +
      (x.paid ? kv("Paid", fmt(x.paid) + " on " + dayMon(x.paidOn)) : "") + "</div>";
    var note = [x.check && x.check.charAt(0).toUpperCase() + x.check.slice(1) + ".", p.notes].filter(Boolean).map(function (n) { return '<span class="muted" style="font-size:14px">' + esc(n) + "</span>"; }).join("");
    var form = "";
    if (x.status === "Marked paid") form = '<button type="button" class="btn ghost" data-act="untick" data-name="' + esc(p.name) + '">Remove the tick</button>';
    else if (x.status !== "Paid" && x.status !== "Nothing to pay") form = early ? '<span class="muted" style="font-size:14px">You can tick this from ' + dayMon(x.from) + ".</span>" :
      '<label class="field">Paid on<input id="bill-date" type="date" min="' + x.from + '" max="' + (today < x.to ? today : x.to) + '" value="' + (today <= x.to ? today : x.due) + '"></label>' +
      (old ? '<span class="muted" style="font-size:14px">This replaces the tick from ' + dayMon(old) + ", which is the only record of that payment so far.</span>" : "") +
      '<button type="button" class="btn" data-act="savetick" data-name="' + esc(p.name) + '">Tick as paid</button>';
    return '<div class="sheet"><div class="sheet-h"><b>' + esc(p.name) + '</b><button type="button" class="icon-btn" data-act="closesheet" aria-label="Close">' + icon("close") + '</button></div><div class="sheet-body">' + info + note + form + "</div></div>";
  }

  // ---------------------------------------------------------------- accounts
  function accountsView(r) {
    if (r.q.tab) { ui.acctTab = r.q.tab; }
    var m = M(), tab = ui.acctTab;
    var add = tab === "bank" ? '<button type="button" class="pill-btn" data-act="newacct">+ Add account</button>' : tab === "inv" ? '<button type="button" class="pill-btn" data-act="newinv">+ Add investment</button>' : '<button type="button" class="pill-btn" data-act="newloan">+ Add loan</button>';
    var body = "";
    if (tab === "bank") {
      var groups = {}, order = GROUP_ORDER.slice();
      m.accounts.forEach(function (a) { var g = a.bucket || "Others"; (groups[g] = groups[g] || []).push(a); if (order.indexOf(g) === -1) order.push(g); });
      body = order.filter(function (g) { return groups[g]; }).map(function (g) {
        var accs = groups[g], total = accs.reduce(function (s, a) { return s + a.balance; }, 0);
        accs.sort(function (a, b) { return Math.abs(b.balance) - Math.abs(a.balance); });
        var limit = ui.expanded[g] ? accs.length : 5;
        var rows = accs.slice(0, limit).map(function (a) {
          var le = m.lastEntry[a.name];
          return '<a class="row" href="#/acct/' + encodeURIComponent(a.name) + '"><span class="av' + (a.type === "card" ? " cc" : a.type === "wallet" ? " wallet" : "") + '">' + esc(initials(a.name)) + '</span><span class="grow"><span class="t">' + esc(a.name) + '</span><span class="s">' + (le ? "Last entry " + relDay(le) : "No entries yet") + '</span></span><span class="amt' + (a.balance < 0 ? " neg" : "") + '">' + fmt(a.balance) + '</span><span class="chev">›</span></a>';
        }).join("");
        var more = accs.length > 5 ? '<button type="button" class="more-btn" data-act="expand" data-g="' + esc(g) + '">' + (ui.expanded[g] ? "Show fewer" : "Show " + (accs.length - 5) + " more") + "</button>" : "";
        var open = !(P.closedGroups || {})[g];
        return '<div class="grp' + (open ? "" : " closed") + '"><button type="button" class="grp-h" data-act="togglegroup" data-g="' + esc(g) + '" aria-expanded="' + open + '"><i style="background:' + groupColor(g) + '"></i><span>' + esc(g) + (open ? "" : " <small>" + accs.length + "</small>") + '</span><b class="' + (total < 0 ? "neg" : "") + '">' + fmt(total) + '</b><span class="chev">' + (open ? "▾" : "▸") + "</span></button>" +
          (open ? '<div class="card list">' + rows + more + "</div>" : "") + "</div>";
      }).join("");
    } else if (tab === "inv") {
      var inv = m.inv.slice().sort(function (a, b) {
        var ia = INV_ORDER.indexOf(a.category), ib = INV_ORDER.indexOf(b.category);
        ia = ia === -1 ? 99 : ia; ib = ib === -1 ? 99 : ib;
        return ia !== ib ? ia - ib : b.value - a.value;
      });
      body = '<div class="card list" style="margin-top:18px">' + (inv.map(function (i) {
        return '<button type="button" class="row" data-act="editinv" data-id="' + i.id + '"><span class="stripe" style="background:' + (INV_COLOR[i.category] || INV_COLOR.Other) + '"></span><span class="grow"><span class="t">' + esc(i.name) + '</span><span class="s">' + esc(i.category + (i.owner ? " · " + i.owner : "")) + '</span></span><span class="amt">' + fmt(i.value) + '</span><span class="chev">›</span></button>';
      }).join("") || '<div class="empty">No investments yet</div>') + "</div>" +
        '<div class="muted" style="font-size:13px;padding:10px 20px">Total ' + fmt(m.invTotal) + "</div>";
    } else {
      body = m.loans.map(function (l) {
        var lp = l.last_payment;
        return '<a class="card loan" style="margin-top:18px;display:flex;color:var(--ink)" href="#/acct/' + encodeURIComponent(l.name) + '"><div style="display:flex;justify-content:space-between;align-items:baseline"><b style="font-size:16px">' + esc(l.name) + '</b><span class="muted" style="font-size:13px">' + (l.entries || 0) + ' entries ›</span></div>' +
          '<div><div class="muted" style="font-size:13px">Outstanding</div><div class="num neg" style="font-size:28px;font-weight:700">' + fmt(-l.outstanding) + "</div></div>" +
          (l.borrowed ? '<div class="bar"><i style="width:' + Math.max(0, Math.min(100, l.repaid_pct || 0)) + '%"></i></div><span class="muted" style="font-size:13px"><b style="color:var(--ink)">' + (l.repaid_pct || 0) + "% repaid</b> of " + fmt(l.borrowed) + " borrowed</span>" : "") +
          '<div class="two"><div><span>Last payment</span><b>' + (lp ? fmt(lp.amount) : "—") + '</b></div><div><span>Paid on</span><b>' + (lp ? dayMon(lp.date) + " " + lp.date.slice(2, 4) : "—") + "</b></div></div></a>";
      }).join("") || '<div class="empty">No loans in the Loans sheet</div>';
      body += '<div class="muted" style="font-size:13px;padding:10px 20px">Record an EMI as a Transfer from your bank account to the loan.</div>';
    }
    return '' +
      '<div class="head" style="align-items:flex-start"><div><h1>Accounts</h1><div class="sub">Net worth <b class="num" style="color:var(--ink)">' + fmt(m.net) + "</b></div></div>" + add + "</div>" +
      '<div class="pad" style="margin-top:14px"><div class="seg">' +
      '<button type="button" data-act="acctab" data-t="bank" class="' + (tab === "bank" ? "on" : "") + '">Bank &amp; cards</button>' +
      '<button type="button" data-act="acctab" data-t="inv" class="' + (tab === "inv" ? "on" : "") + '">Investments</button>' +
      '<button type="button" data-act="acctab" data-t="loans" class="' + (tab === "loans" ? "on" : "") + '">Loans</button></div></div><div class="swipe" id="acct-body">' + body + "</div>";
  }

  function accountView(r) {
    var name = r.arg, a = account(name);
    if (!a) return '<div class="pad" style="padding-top:12px"><a class="back" href="#/accounts">' + icon("back") + 'Accounts</a></div><div class="empty">Account not found</div>';
    var txns = M().txns.filter(function (t) { return t.account === name; });
    var ym = curYm(), inM = txns.filter(function (t) { return ymOf(t.date) === ym; });
    var out = inM.filter(function (t) { return t.amount < 0; }).reduce(function (s, t) { return s - t.amount; }, 0);
    var inn = inM.filter(function (t) { return t.amount > 0; }).reduce(function (s, t) { return s + t.amount; }, 0);
    var by = {}, order = [];
    txns.forEach(function (t) { var k = ymOf(t.date); if (!by[k]) { by[k] = []; order.push(k); } by[k].push(t); });
    order.sort().reverse();
    var openKey = function (k, i) { var key = name + "|" + k; return key in ui.openMonths ? ui.openMonths[key] : i === 0; };
    var months = order.map(function (k, i) {
      var list = by[k], net = list.reduce(function (s, t) { return s + t.amount; }, 0), open = openKey(k, i);
      return '<div class="card" style="margin-top:8px;overflow:hidden"><button type="button" class="mhead" data-act="togglemonth" data-key="' + esc(name + "|" + k) + '" data-open="' + (open ? 1 : 0) + '"><span class="muted" style="width:16px;font-size:13px">' + (open ? "▾" : "▸") + '</span><span class="grow"><b>' + ymLong(k) + '</b><span class="muted" style="font-size:13px">' + list.length + (list.length === 1 ? " entry" : " entries") + '</span></span><b class="num' + (net > 0 ? " pos" : "") + '">' + fmtSigned(net) + "</b></button>" +
        (open ? '<div class="list" style="border-top:1px solid var(--line)">' + list.map(function (t) {
          return '<button type="button" class="row" data-act="edit" data-acc="' + esc(t.account) + '" data-id="' + esc(t.id) + '"><span class="day"><b>' + (+String(t.date).slice(8, 10) || "") + "</b><span>" + (t.date ? MON[+t.date.slice(5, 7) - 1] : "") + '</span></span><span class="grow"><span class="t">' + esc(t.details || catOf(t)) + '</span><span class="s" style="color:var(--accent)">' + esc(catOf(t)) + '</span></span><span class="amt' + (t.amount > 0 ? " pos" : "") + '">' + fmtSigned(t.amount) + (t.pending ? '<small class="pending">Waiting to sync</small>' : "<small>Bal " + fmt(t.balance) + "</small>") + "</span></button>";
        }).join("") + "</div>" : "") + "</div>";
    }).join("");
    var typeLabel = { bank: "Bank account", wallet: "Wallet", card: "Credit card", loan: "Loan" }[a.type] || a.type;
    var isLoanAcct = a.type === "loan";
    return '' +
      '<div class="pad" style="padding-top:12px;display:flex;justify-content:space-between;align-items:center"><a class="back" href="#/accounts' + (isLoanAcct ? "?tab=loans" : "") + '">' + icon("back") + 'Accounts</a>' + (isLoanAcct ? "" : '<button type="button" class="pill-btn" data-act="editacct" data-name="' + esc(name) + '">Edit</button>') + "</div>" +
      '<div class="card p" style="margin-top:8px;display:flex;flex-direction:column;gap:12px">' +
      '<div style="display:flex;align-items:center;gap:12px"><span class="av' + (a.type === "card" ? " cc" : a.type === "wallet" ? " wallet" : "") + '" style="width:44px;height:44px;font-size:14px">' + esc(initials(name)) + '</span><div><div style="font-size:20px;font-weight:700">' + esc(name) + '</div><div class="muted" style="font-size:13px">' + esc(typeLabel + " · " + (a.bucket || "Others")) + "</div></div></div>" +
      '<div><div class="muted" style="font-size:13px">Balance</div><div class="num' + (a.balance < 0 ? " neg" : "") + '" style="font-size:32px;font-weight:700">' + fmt(a.balance) + "</div></div>" +
      '<div class="two"><div><span>Out in ' + MON[+ym.slice(5, 7) - 1] + "</span><b>" + fmt(out) + '</b></div><div><span>In / credited</span><b class="pos">' + fmtSigned(inn) + "</b></div></div>" +
      (isLoanAcct ? '<a class="btn small ghost" href="#/add?transfer=1&to=' + encodeURIComponent(name) + '" style="align-self:flex-start">Record a repayment</a></div>' : '<a class="btn small ghost" href="#/reconcile?acct=' + encodeURIComponent(name) + '" style="align-self:flex-start">Check balance</a></div>') +
      '<div class="label">Entries by month<span style="text-transform:none;letter-spacing:0;font-weight:500;font-size:13px">Balance after each</span></div>' +
      '<div>' + (months || '<div class="empty">No entries yet</div>') + "</div>" +
      '<div class="pad" style="margin-top:16px"><a class="btn ghost" href="#/add?acct=' + encodeURIComponent(name) + '">' + icon("plus") + "Add entry to " + esc(name) + "</a></div>";
  }

  // ---------------------------------------------------------------- reconcile
  function reconcileView(r) {
    var h = health(), m = M(), rec = ui.rec;
    if (r.q.acct && rec.acct !== r.q.acct) { rec.acct = r.q.acct; rec.value = ""; rec.result = null; }
    if (!rec.acct && m.accounts.length) rec.acct = m.accounts[0].name;
    var a = account(rec.acct);
    var isCard = a && a.type === "card";
    var res = "";
    if (rec.result) {
      if (Math.abs(rec.result.diff) < 1) res = '<div class="result ok">✓ Matches the app</div>';
      else res = '<div class="result bad"><span>' + fmt(Math.abs(rec.result.diff)) + " apart — app " + (isCard ? fmt(Math.abs(a.balance)) : fmt(a.balance)) + ", bank " + (isCard ? fmt(Math.abs(rec.result.target)) : fmt(rec.result.target)) + ". An entry may be missing or wrong.</span>" +
        '<div style="display:flex;gap:8px"><a class="btn small ghost" style="flex:1" href="#/acct/' + encodeURIComponent(rec.acct) + '">See entries</a><button type="button" class="btn small warn" style="flex:1" data-act="tbs">Add to To Be Solved</button></div></div>';
    }
    return '' +
      '<div class="pad" style="padding-top:12px"><a class="back" href="#/home">' + icon("back") + "Home</a></div>" +
      '<div style="padding:4px 20px 0"><h1 style="margin:0;font-size:26px">Reconcile</h1><div class="muted" style="font-size:14px">Check the app against your bank, and keep the data clean</div></div>' +
      '<div class="label">Health checks</div><div class="card list">' +
      '<div class="row"><span class="check' + (Math.abs(h.transfer) < 1 ? " ok" : "") + '">' + (Math.abs(h.transfer) < 1 ? "✓" : "!") + '</span><span class="grow"><span class="t">Transfers net to ' + fmt(h.transfer) + '</span><span class="s">' + (Math.abs(h.transfer) < 1 ? "Every transfer out has a matching transfer in" : "Some transfer is missing its other side") + "</span></span></div>" +
      '<a class="row" href="#/cat/To%20Be%20Solved"><span class="check' + (h.tbs ? "" : " ok") + '">' + (h.tbs ? "!" : "✓") + '</span><span class="grow"><span class="t">To Be Solved · ' + h.tbs + (h.tbs === 1 ? " row" : " rows") + '</span><span class="s">' + (h.tbs ? fmt(h.tbsSum) + " of balance gaps not yet explained" : "Nothing unexplained") + "</span></span>" + (h.tbs ? '<span style="font-weight:600">Review</span>' : "") + "</a>" +
      '<a class="row" href="#/fix"><span class="check' + (h.uncat ? "" : " ok") + '">' + (h.uncat ? "!" : "✓") + '</span><span class="grow"><span class="t">' + h.uncat + (h.uncat === 1 ? " entry" : " entries") + ' without a category</span><span class="s">' + (h.uncat ? fmt(h.uncatSum) + " in total" : "All categorised") + "</span></span>" + (h.uncat ? '<span style="font-weight:600">Fix</span>' : "") + "</a></div>" +
      '<div class="label">Check a balance</div><div class="card p" style="display:flex;flex-direction:column;gap:12px">' +
      '<label class="field">Account<select id="rec-acct">' + m.accounts.map(function (x) { return '<option' + (x.name === rec.acct ? " selected" : "") + ">" + esc(x.name) + "</option>"; }).join("") + "</select></label>" +
      (a ? '<div class="muted" style="font-size:13px">App says <b class="num" style="color:var(--ink)">' + (isCard ? fmt(Math.abs(a.balance)) + (a.balance <= 0 ? " owed" : " in credit") : fmt(a.balance)) + "</b></div>" : "") +
      '<label class="field">' + (isCard ? "Amount owed on the card (from the bank app or statement)" : "Balance on the bank app or statement") + '<input id="rec-val" type="text" inputmode="decimal" placeholder="0" value="' + esc(rec.value) + '"></label>' +
      '<button type="button" class="btn" data-act="compare">Compare</button>' + res + "</div>" +
      '<div class="muted" style="font-size:13px;padding:16px 20px">Statements are still imported with the scripts on the Mac.</div>';
  }

  // ---------------------------------------------------------------- add / edit
  function startAdd(r) {
    if (ui.add) return ui.add;
    var s = { kind: "spend", amt: "", details: "", cat: null, acc: null, from: null, to: null, date: todayIso(), edit: null };
    if (r.name === "edit") {
      var t = M().txns.filter(function (x) { return x.account === r.arg && String(x.id) === r.arg2; })[0];
      if (t) {
        s.edit = { account: t.account, id: t.id, pending: !!t.pending, ref: t.ref };
        s.kind = t.amount > 0 ? "income" : "spend";
        if (catOf(t) === "Transfer") s.kind = t.amount > 0 ? "income" : "spend";
        s.amt = String(Math.abs(t.amount)).replace(/\.0+$/, "");
        s.details = t.details || ""; s.cat = catOf(t) === "Uncategorized" ? null : catOf(t);
        s.acc = t.account; s.date = t.date || todayIso();
      }
    }
    var names = M().accounts.map(function (a) { return a.name; });
    if (!s.acc) s.acc = (r.q.acct && names.indexOf(r.q.acct) !== -1) ? r.q.acct : (P.lastAccount && names.indexOf(P.lastAccount) !== -1 ? P.lastAccount : names[0]);
    s.from = s.acc; s.to = names.filter(function (n) { return n !== s.acc; })[0];
    if (r.q.transfer) { s.kind = "transfer"; if (r.q.to) s.to = r.q.to; if (s.from === s.to) s.from = names[0]; }
    // Chips are fixed when the screen opens, so they don't move as you tap.
    s.accList = [s.acc].concat(topAccounts(4).filter(function (n) { return n !== s.acc; })).slice(0, 2);
    s.toList = [s.to].concat(topAccounts(4).filter(function (n) { return n !== s.to; })).slice(0, 2);
    ui.add = s; return s;
  }
  function amtLabel(s) {
    if (!s.amt) return "₹0";
    var p = s.amt.split(".");
    return "₹" + Number(p[0] || 0).toLocaleString("en-IN") + (p.length > 1 ? "." + p[1] : "");
  }
  function saveLabel(s) {
    if (s.edit) return "Save changes";
    var a = amtLabel(s);
    if (s.kind === "transfer") return "Move " + a + (s.from && s.to ? " · " + s.from + " → " + s.to : "");
    return "Save " + a + (s.cat ? " · " + s.cat : s.amt ? ", no category" : "");
  }
  function addView(r) {
    var s = startAdd(r);
    if (r.name === "edit" && !s.edit) return '<div class="add"><div class="add-top"><a class="icon-btn" href="#/home" aria-label="Close">' + icon("close") + '</a></div><div class="empty">That entry has changed or is gone. Go back and open it again.</div></div>';
    var chip = function (on) { return "chip" + (on ? " on" : ""); };
    var kinds = s.edit ? [["spend", "Spend"], ["income", "Income"]] : [["spend", "Spend"], ["income", "Income"], ["transfer", "Transfer"]];
    var cats = topCategories(s.kind === "income" ? "income" : "spend", 6);
    if (s.cat && cats.indexOf(s.cat) === -1) cats = [s.cat].concat(cats.slice(0, 5));
    var accChips = function (field, list) {
      if (s[field] && list.indexOf(s[field]) === -1) list = [s[field]].concat(list.slice(0, 1));
      return '<div class="chips">' + list.map(function (n) { return '<button type="button" class="' + chip(s[field] === n) + '" data-act="pick" data-f="' + field + '" data-v="' + esc(n) + '">' + esc(n) + "</button>"; }).join("") +
        '<button type="button" class="chip more" data-act="acctpicker" data-f="' + field + '">All ›</button></div>';
    };
    var middle = s.kind === "transfer"
      ? '<div class="sec"><span class="k">From</span>' + accChips("from", s.accList) + '</div><div class="sec"><span class="k">To</span>' + accChips("to", s.toList) + "</div>"
      : '<div class="sec"><span class="k">Category</span><div class="chips">' + cats.map(function (c) { return '<button type="button" class="' + chip(s.cat === c) + '" data-act="pick" data-f="cat" data-v="' + esc(c) + '">' + esc(c) + "</button>"; }).join("") +
        '<button type="button" class="chip more" data-act="catpicker" data-for="add">All ›</button></div></div>' +
        '<div class="sec"><span class="k">' + (s.kind === "income" ? "Paid into" : "Paid from") + "</span>" + accChips("acc", s.accList) + "</div>";
    var d = s.date === todayIso() ? "Today" : dayMon(s.date);
    return '<div class="add">' +
      '<div class="add-top"><button type="button" class="icon-btn" data-act="closeadd" aria-label="Close">' + icon("close") + "</button>" +
      '<div class="seg" style="flex:none">' + kinds.map(function (k) { return '<button type="button" data-act="kind" data-k="' + k[0] + '" class="' + (s.kind === k[0] ? "on" : "") + '">' + k[1] + "</button>"; }).join("") + "</div>" +
      '<label class="datebtn"><span id="date-label">' + d + '</span><input type="date" id="add-date" value="' + s.date + '" aria-label="Date"></label></div>' +
      '<div class="amount"><div class="num" id="amt" style="color:' + (s.kind === "income" ? "var(--ok)" : "var(--ink)") + '">' + amtLabel(s) + "</div>" +
      '<input id="add-details" type="text" placeholder="Details (optional)" aria-label="Details (optional)" value="' + esc(s.details) + '" autocomplete="off"></div>' +
      middle +
      '<div class="add-bottom"><div class="keys">' + ["1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "0", "del"].map(function (k) { return '<button type="button" data-act="key" data-k="' + k + '" aria-label="' + (k === "del" ? "Delete digit" : k) + '">' + (k === "del" ? "⌫" : k) + "</button>"; }).join("") + "</div>" +
      '<div class="add-actions">' + (s.edit ? '<button type="button" class="del-btn" data-act="delete" aria-label="Delete entry">' + icon("trash") + "</button>" : "") +
      '<button type="button" class="btn" id="save-btn" data-act="save">' + esc(saveLabel(s)) + "</button></div></div></div>";
  }
  function paintAmount() {
    var s = ui.add; if (!s) return;
    var a = document.getElementById("amt"); if (a) a.textContent = amtLabel(s);
    var b = document.getElementById("save-btn"); if (b) b.textContent = saveLabel(s);
  }
  function doSave() {
    var s = ui.add; if (!s) return;
    var amt = Math.abs(parseFloat(s.amt));
    if (!amt) { toast("Enter an amount"); return; }
    var det = (document.getElementById("add-details") || {}).value;
    if (det !== undefined) s.details = det.trim();
    if (s.kind === "transfer") {
      if (!s.from || !s.to || s.from === s.to) { toast("Pick two different accounts"); return; }
      enqueue("add_transfer", { from: s.from, to: s.to, date: s.date, details: s.details || "", amount: amt }, "Transfer saved");
      finishAdd(); return;
    }
    if (!s.acc) { toast("Pick an account"); return; }
    var signed = s.kind === "income" ? amt : -amt;
    var details = s.details || s.cat || (s.kind === "income" ? "Income" : "Expense");
    var payload = { account: s.acc, date: s.date, details: details, category: s.cat || "", amount: signed };
    P.lastAccount = s.acc; savePrefs();
    if (!s.edit) { enqueue("add_transaction", payload, "Saved · " + fmt(amt).replace("−", "") + (s.cat ? " " + s.cat : "")); finishAdd(); return; }
    var e = s.edit;
    if (e.pending) {
      var op = Q.filter(function (o) { return o.ref === e.ref; })[0];
      if (!op || op.inflight || op.action !== "add_transaction") { toast("Still saving that one — try again in a moment"); return; }
      op.payload = payload; saveQ(); toast("Saved"); finishAdd(); return;
    }
    if (e.account !== s.acc) {
      enqueue("delete_transaction", { account: e.account, id: e.id });
      enqueue("add_transaction", payload, "Moved to " + s.acc);
    } else {
      enqueue("update_transaction", Object.assign({ id: e.id }, payload), "Saved");
    }
    finishAdd();
  }
  function doDelete() {
    var s = ui.add; if (!s || !s.edit) return;
    var e = s.edit;
    if (e.pending) {
      var i = -1; Q.forEach(function (o, k) { if (o.ref === e.ref) i = k; });
      if (i === -1 || Q[i].inflight) { toast("Still saving that one — try again in a moment"); return; }
      Q.splice(i, 1); saveQ(); toast("Deleted"); finishAdd(); return;
    }
    enqueue("delete_transaction", { account: e.account, id: e.id }, "Deleted");
    finishAdd();
  }
  function finishAdd() {
    ui.add = null;
    if (inApp) history.back(); else location.replace("#/home");
  }

  // ---------------------------------------------------------------- sheets
  function openSheet(html) { var el = document.getElementById("sheet"); el.innerHTML = html; el.hidden = false; }
  function closeSheet() { var el = document.getElementById("sheet"); el.hidden = true; el.innerHTML = ""; }
  var pickerCtx = null;
  function catPickerSheet(filter) {
    var typed = (filter || "").trim(), f = typed.toLowerCase();
    var every = allCategoryNames();
    var names = every.filter(function (n) { return !NOT_PICKABLE[n] && (!f || n.toLowerCase().indexOf(f) !== -1); });
    var exists = every.some(function (n) { return n.toLowerCase() === f; });
    var kind = ui.add && ui.add.kind === "income" ? "income" : "spend";
    var body = (f ? "" : '<span class="k">Used most</span><div class="chips">' + topCategories(kind, 7).map(function (n) { return '<button type="button" class="chip" data-act="pickercat" data-v="' + esc(n) + '">' + esc(n) + "</button>"; }).join("") + '</div><span class="k" style="margin-top:18px">All categories</span>') +
      (names.length ? '<div class="plain-list">' + names.map(function (n) { return '<button type="button" class="row" data-act="pickercat" data-v="' + esc(n) + '"><span class="grow"><span class="t">' + esc(n) + "</span></span></button>"; }).join("") + "</div>" : "") +
      (f && !exists ? '<div class="newcat"><b>Add “' + esc(typed) + '” as a new category</b><label class="field">Group<select id="newcat-group">' + CAT_GROUPS.map(function (g) { return "<option" + (g === (kind === "income" ? "Income" : "Monthly") ? " selected" : "") + ">" + g + "</option>"; }).join("") + "</select></label>" +
        '<button type="button" class="btn" data-act="newcat">Add and use it</button></div>' : "");
    return '<div class="sheet"><div class="sheet-h"><b>Pick a category</b><button type="button" class="icon-btn" data-act="closesheet" aria-label="Close">' + icon("close") + "</button></div>" +
      '<div class="sheet-body"><input class="search" id="picker-search" type="search" placeholder="Search or add a category" aria-label="Search or add a category" autocomplete="off" value="' + esc(filter || "") + '">' +
      '<div id="picker-list">' + body + "</div></div></div>";
  }
  function acctPickerSheet(field) {
    return '<div class="sheet"><div class="sheet-h"><b>Pick an account</b><button type="button" class="icon-btn" data-act="closesheet" aria-label="Close">' + icon("close") + "</button></div>" +
      '<div class="sheet-body"><div class="plain-list">' + M().accounts.concat(field === "acc" ? [] : M().loans).map(function (a) { return '<button type="button" class="row" data-act="pickeracct" data-f="' + field + '" data-v="' + esc(a.name) + '"><span class="grow"><span class="t">' + esc(a.name) + '</span><span class="s">' + esc(a.bucket || "") + '</span></span><span class="amt">' + fmt(a.balance) + "</span></button>"; }).join("") + "</div></div></div>";
  }
  function formSheet(title, fields, submitAct, extra, note) {
    return '<div class="sheet"><div class="sheet-h"><b>' + esc(title) + '</b><button type="button" class="icon-btn" data-act="closesheet" aria-label="Close">' + icon("close") + "</button></div>" +
      '<div class="sheet-body">' + fields + '<button type="button" class="btn" data-act="' + submitAct + '">Save</button>' + (extra || "") +
      '<span class="muted" style="font-size:13px">' + (note || "This saves straight to the Sheet, so it needs a connection.") + '</span></div></div>';
  }
  function sel(id, label, opts, val) { return '<label class="field">' + label + '<select id="' + id + '">' + opts.map(function (o) { return "<option" + (o === val ? " selected" : "") + ">" + esc(o) + "</option>"; }).join("") + "</select></label>"; }
  function inp(id, label, val, type) { return '<label class="field">' + label + '<input id="' + id + '" type="' + (type || "text") + '" value="' + esc(val == null ? "" : val) + '"' + (type === "number" ? ' inputmode="decimal"' : "") + "></label>"; }
  function groupsList() { var g = GROUP_ORDER.slice(); M().accounts.forEach(function (a) { if (a.bucket && g.indexOf(a.bucket) === -1) g.push(a.bucket); }); return g; }
  function direct(action, payload, done) {
    apiPost(action, payload).then(function (res) {
      if (res && res.error) { toast("Couldn't save: " + res.error); return; }
      closeSheet(); toast("Saved"); if (done) done(); refresh(true);
    }).catch(function (err) { toast(err.auth ? "PIN needed again" : "No connection — try again when online"); if (err.auth) render(); });
  }

  // ---------------------------------------------------------------- events
  var actions = {
    refresh: function () { sync.error = null; flush(); refresh(); },
    homebalance: function (el) { P.homeBalance = el.dataset.v; savePrefs(); render(); },
    moreentries: function () { ui.entriesShown += 60; render(); },
    month: function (el) { var cur = curYm(), ym = addYm(ui.spendYm || cur, +el.dataset.d); if (ym > cur) return; ui.spendYm = ym; render(); },
    pickmonth: function (el) { ui.spendYm = el.dataset.ym; render(); },
    spendopen: function (el) { ui.spendOpen[el.dataset.key] = !ui.spendOpen[el.dataset.key]; render(); },
    limits: function () { openSheet(limitsSheet()); },
    savelimits: function () {
      var next = {}, bad = false, parts = 0;
      ["total"].concat(BUCKETS.map(function (b) { return b.key; })).forEach(function (k) {
        var v = parseFloat(document.getElementById("lim-" + k).value);
        if (!(v >= 0) || (k === "total" && !v)) bad = true;
        next[k] = v; if (k !== "total") parts += v;
      });
      if (bad) { toast("Type an amount for each limit"); return; }
      if (parts > next.total) { toast("The parts add up to " + fmt(parts) + ", more than the total"); return; }
      P.limits = next; savePrefs(); closeSheet(); render();
    },
    allcats: function () { openSheet(allCatsSheet("")); bindSearch("cat-search", "cat-list", function (v) { return allCatsSheet(v); }); },
    closesheet: function () { closeSheet(); },
    catmonth: function (el) { var r = parseRoute(); history.replaceState(null, "", "#/cat/" + encodeURIComponent(r.arg) + "?ym=" + el.dataset.ym); render(); },
    catsort: function (el) { ui.catSum = el.dataset.s === "sum"; if (!ui.catSum) ui.catSort = el.dataset.s; render(); },
    fixopen: function (el) { ui.fixOpen = ui.fixOpen === el.dataset.key ? null : el.dataset.key; render(); },
    fixpick: function (el) { setCategory(el.dataset.acc, el.dataset.id, el.dataset.cat); },
    billmonth: function (el) { ui.billsYm = addYm(ui.billsYm || curYm(), +el.dataset.d); render(); },
    billinfo: function (el) { var x = findPayable(el.dataset.name); if (x) openSheet(billSheet(x)); },
    tick: function (el) {
      var x = findPayable(el.dataset.name), today = todayIso(); if (!x) return;
      if (x.status === "Marked paid") { markPaid(x, ""); return; }
      if (today < x.from || today > x.to || replacesTick(x)) { openSheet(billSheet(x)); return; }
      markPaid(x, today);
    },
    untick: function (el) { var x = findPayable(el.dataset.name); closeSheet(); if (x) markPaid(x, ""); },
    savetick: function (el) {
      var x = findPayable(el.dataset.name), v = document.getElementById("bill-date").value; if (!x) return;
      if (!v || v < x.from || v > x.to || v > todayIso()) { toast("Pick a date from " + dayMon(x.from) + " to " + dayMon(todayIso() < x.to ? todayIso() : x.to)); return; }
      closeSheet(); markPaid(x, v);
    },
    acctab: function (el) { ui.acctTab = el.dataset.t; history.replaceState(null, "", "#/accounts"); render(); },
    togglegroup: function (el) {
      var c = P.closedGroups = P.closedGroups || {}, g = el.dataset.g;
      if (c[g]) delete c[g]; else c[g] = 1;
      savePrefs(); render();
    },
    expand: function (el) { ui.expanded[el.dataset.g] = !ui.expanded[el.dataset.g]; render(); },
    togglemonth: function (el) { ui.openMonths[el.dataset.key] = el.dataset.open !== "1"; render(); },
    edit: function (el) { go("#/edit/" + encodeURIComponent(el.dataset.acc) + "/" + encodeURIComponent(el.dataset.id)); },
    closeadd: function () { ui.add = null; if (inApp) history.back(); else location.replace("#/home"); },
    kind: function (el) { var s = ui.add; s.kind = el.dataset.k; if (s.kind !== "transfer") { var c = topCategories(s.kind === "income" ? "income" : "spend", 6); if (s.cat && c.indexOf(s.cat) === -1 && !s.edit) s.cat = null; } keepDetails(); render(); },
    pick: function (el) { var s = ui.add; s[el.dataset.f] = el.dataset.v; keepDetails(); render(); },
    key: function (el) {
      var s = ui.add, k = el.dataset.k, a = s.amt;
      if (k === "del") a = a.slice(0, -1);
      else if (k === ".") { if (a.indexOf(".") === -1) a = (a || "0") + "."; }
      else { if (a.indexOf(".") !== -1 && a.split(".")[1].length >= 2) return; if (a.replace(".", "").length >= 10) return; a = (a === "0" ? "" : a) + k; }
      s.amt = a; paintAmount();
    },
    save: function () { doSave(); },
    delete: function () { doDelete(); },
    catpicker: function (el) {
      pickerCtx = { for: el.dataset.for, acc: el.dataset.acc, id: el.dataset.id };
      keepDetails();
      openSheet(catPickerSheet("")); bindSearch("picker-search", "picker-list", function (v) { return catPickerSheet(v); });
    },
    pickercat: function (el) { useCategory(el.dataset.v); },
    newcat: function () {
      var n = (document.getElementById("picker-search").value || "").trim();
      var g = document.getElementById("newcat-group").value;
      if (!n) { toast("Type a name"); return; }
      if (!allCategoryNames().some(function (x) { return x.toLowerCase() === n.toLowerCase(); })) enqueue("add_category", { name: n, group_name: g });
      useCategory(n);
    },
    acctpicker: function (el) { keepDetails(); openSheet(acctPickerSheet(el.dataset.f)); },
    pickeracct: function (el) { ui.add[el.dataset.f] = el.dataset.v; closeSheet(); render(); },
    compare: function () {
      var rec = ui.rec, a = account(rec.acct);
      rec.value = document.getElementById("rec-val").value;
      var v = parseFloat(String(rec.value).replace(/[₹,\s]/g, ""));
      if (isNaN(v) || !a) { toast("Type the balance first"); return; }
      var target = a.type === "card" ? -Math.abs(v) : v;
      rec.result = { diff: target - a.balance, target: target };
      render();
    },
    tbs: function () {
      var rec = ui.rec; if (!rec.result) return;
      enqueue("add_transaction", { account: rec.acct, date: todayIso(), details: "Balance adjustment", category: "To Be Solved", amount: Math.round(rec.result.diff * 100) / 100 }, "Added to To Be Solved");
      rec.result = null; rec.value = ""; render();
    },
    newacct: function () { openSheet(formSheet("New account", inp("f-name", "Name", "") + sel("f-type", "Type", ["bank", "wallet", "card"], "bank") + sel("f-group", "Group", groupsList(), "Others"), "saveacct")); },
    saveacct: function () {
      var n = document.getElementById("f-name").value.trim(); if (!n) { toast("Type a name"); return; }
      if (account(n)) { toast("That account already exists"); return; }
      direct("add_account", { name: n, type: document.getElementById("f-type").value, bucket: document.getElementById("f-group").value });
    },
    editacct: function (el) {
      var a = account(el.dataset.name); if (!a) return;
      pickerCtx = { acct: a.name };
      openSheet(formSheet("Edit " + a.name, sel("f-type", "Type", ["bank", "wallet", "card"], a.type) + sel("f-group", "Group", groupsList(), a.bucket || "Others"), "updateacct"));
    },
    updateacct: function () { direct("update_account", { name: pickerCtx.acct, type: document.getElementById("f-type").value, bucket: document.getElementById("f-group").value }); },
    newloan: function () {
      openSheet(formSheet("New loan", inp("f-name", "Loan name", "") + inp("f-amt", "Amount borrowed (₹)", "", "number") + inp("f-date", "Date borrowed", todayIso(), "date"), "saveloan"));
    },
    saveloan: function () {
      var n = document.getElementById("f-name").value.trim();
      var amt = Math.abs(parseFloat(document.getElementById("f-amt").value) || 0);
      var dt = document.getElementById("f-date").value || todayIso();
      if (!n) { toast("Type a name"); return; }
      if (account(n)) { toast("That name is already used"); return; }
      direct("add_account", { name: n, type: "Loan", bucket: "Loans" }, function () {
        if (amt) enqueue("add_transaction", { account: n, date: dt, details: "Disbursement", category: "Disbursement", amount: -amt });
        ui.acctTab = "loans";
      });
    },
    newinv: function () { pickerCtx = { inv: null }; openSheet(invForm(null)); },
    editinv: function (el) { var i = M().inv.filter(function (x) { return String(x.id) === el.dataset.id; })[0]; if (!i) return; pickerCtx = { inv: i.id }; openSheet(invForm(i)); },
    saveinv: function () {
      var p = { name: document.getElementById("f-name").value.trim(), owner: document.getElementById("f-owner").value, category: document.getElementById("f-cat").value, value: parseFloat(document.getElementById("f-val").value) || 0 };
      if (!p.name) { toast("Type a name"); return; }
      if (pickerCtx.inv) direct("update_investment", Object.assign({ id: pickerCtx.inv }, p)); else direct("add_investment", p);
    },
    delinv: function () { if (pickerCtx && pickerCtx.inv) direct("delete_investment", { id: pickerCtx.inv }); }
  };
  function invForm(i) {
    return formSheet(i ? "Edit investment" : "New investment",
      inp("f-name", "Name", i ? i.name : "") + sel("f-owner", "Owner", OWNERS.concat(i && i.owner && OWNERS.indexOf(i.owner) === -1 ? [i.owner] : []), i ? i.owner : "Pramod") +
      sel("f-cat", "Category", INV_ORDER.concat(i && INV_ORDER.indexOf(i.category) === -1 ? [i.category] : []), i ? i.category : "Equity") + inp("f-val", "Value (₹)", i ? i.value : "", "number"),
      "saveinv", i ? '<button type="button" class="btn ghost" style="color:var(--neg);border-color:var(--neg)" data-act="delinv">Delete this investment</button>' : "");
  }
  function keepDetails() { var d = document.getElementById("add-details"); if (d && ui.add) ui.add.details = d.value; }
  function useCategory(name) {
    closeSheet();
    if (pickerCtx && pickerCtx.for === "fix") { setCategory(pickerCtx.acc, pickerCtx.id, name); return; }
    if (ui.add) { ui.add.cat = name; render(); }
  }
  function setCategory(acc, id, cat) {
    var t = M().txns.filter(function (x) { return x.account === acc && String(x.id) === String(id); })[0];
    if (!t) return;
    if (t.pending) {
      var op = Q.filter(function (o) { return o.ref === t.ref; })[0];
      if (op && !op.inflight && op.action === "add_transaction") { op.payload.category = cat; saveQ(); }
    } else {
      enqueue("update_transaction", { account: t.account, id: t.id, date: t.date, details: t.details, category: cat, amount: t.amount });
    }
    ui.fixOpen = null;
    var next = M().household.filter(isUncat)[0];
    if (next) ui.fixOpen = next.account + "#" + next.id;
    render();
  }
  function bindSearch(inputId, listId, builder) {
    var input = document.getElementById(inputId);
    if (!input) return;
    input.addEventListener("input", function () {
      var tmp = document.createElement("div"); tmp.innerHTML = builder(input.value);
      var fresh = tmp.querySelector("#" + listId);
      document.getElementById(listId).innerHTML = fresh ? fresh.innerHTML : "";
    });
  }

  // ---------------------------------------------------------------- swipe between Accounts tabs
  // Left goes to the next tab, right to the previous one. Up/down scrolling is
  // left to the browser (touch-action: pan-y on .swipe), and touches starting
  // at the screen edge are left to the phone's own back gesture.
  var ACCT_TABS = ["bank", "inv", "loans"], EDGE = 24, SWIPE_MIN = 60;
  var drag = null, swipedAt = 0;
  function acctBody() { return document.getElementById("acct-body"); }
  function endDrag() { var b = acctBody(); if (b) b.style.transform = ""; drag = null; }
  document.addEventListener("touchstart", function (e) {
    if (drag) endDrag();
    var t = e.touches[0];
    if (e.touches.length !== 1 || !e.target.closest("#acct-body")) return;
    if (t.clientX < EDGE || t.clientX > window.innerWidth - EDGE) return;
    drag = { x: t.clientX, y: t.clientY, dx: 0, on: false };
  }, { passive: true });
  document.addEventListener("touchmove", function (e) {
    if (!drag) return;
    var t = e.touches[0], dx = t.clientX - drag.x, dy = t.clientY - drag.y;
    if (!drag.on) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      if (Math.abs(dx) < Math.abs(dy) * 1.5) { drag = null; return; }
      drag.on = true;
    }
    drag.dx = dx;
    var b = acctBody(), there = ACCT_TABS[ACCT_TABS.indexOf(ui.acctTab) + (dx < 0 ? 1 : -1)];
    if (b) b.style.transform = "translateX(" + Math.round(there ? dx : dx / 5) + "px)";
  }, { passive: true });
  document.addEventListener("touchend", function () {
    if (!drag) return;
    var d = drag, next = ACCT_TABS[ACCT_TABS.indexOf(ui.acctTab) + (d.dx < 0 ? 1 : -1)];
    endDrag();
    if (!d.on) return;
    swipedAt = Date.now();
    if (Math.abs(d.dx) < SWIPE_MIN || !next || !acctBody()) return;
    actions.acctab({ dataset: { t: next } });
    window.scrollTo(0, 0);
    acctBody().classList.add(d.dx < 0 ? "from-right" : "from-left");
  });
  document.addEventListener("touchcancel", endDrag);
  // Lifting the finger after a swipe must not also open the row under it.
  document.addEventListener("click", function (e) { if (Date.now() - swipedAt < 350) { e.preventDefault(); e.stopPropagation(); } }, true);

  document.addEventListener("click", function (e) {
    var el = e.target.closest("[data-act]");
    if (!el) { if (e.target.id === "sheet") closeSheet(); return; }
    var fn = actions[el.dataset.act];
    if (fn) { e.preventDefault(); fn(el); }
  });
  document.addEventListener("change", function (e) {
    if (e.target.id === "add-date" && ui.add) { ui.add.date = e.target.value || todayIso(); keepDetails(); render(); }
    if (e.target.id === "rec-acct") { ui.rec.acct = e.target.value; ui.rec.value = ""; ui.rec.result = null; history.replaceState(null, "", "#/reconcile"); render(); }
  });
  document.addEventListener("input", function (e) { if (e.target.id === "add-details" && ui.add) ui.add.details = e.target.value; });
  // Physical keyboard on the Add screen (desktop): digits, dot, backspace, enter.
  document.addEventListener("keydown", function (e) {
    if (!ui.add || e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
    var k = e.key;
    if (/^[0-9.]$/.test(k)) actions.key({ dataset: { k: k } });
    else if (k === "Backspace") actions.key({ dataset: { k: "del" } });
    else if (k === "Enter") doSave();
  });

  // ---------------------------------------------------------------- boot
  render();
  refresh(true);
  if (Q.length) flush();
  if ("serviceWorker" in navigator) window.addEventListener("load", function () { navigator.serviceWorker.register("sw.js").catch(function () {}); });
})();
