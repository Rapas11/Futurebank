(() => {
  'use strict';

  // ------------------------------------------------------------------ state

  const state = {
    user: null,
    accounts: [],
    transactions: [],
    totals: { totalCents: 0, availableCents: 0, holdCents: 0, accountCount: 0 },
    payees: [],
    scheduled: [],
    wires: [],
    beneficiaries: [],
    cardRequest: null,
    loans: [],
    notifications: [],
    support: [],
    faqs: [],
    supportOnline: false,
    supportUnread: 0,
    deposits: [],
    externalAccounts: [],
    budgets: [],
    redemptions: [],
    recentRecipients: [],
    offers: [],
    loginEvents: [],
    sessions: [],
    spending: { monthStart: '', totalCents: 0, categories: [] },
    loading: true,
    filter: { accountId: '', category: '', q: '' },
  };

  const body = document.body;
  const screens = Array.from(document.querySelectorAll('.screen'));
  const tabs = Array.from(document.querySelectorAll('.tab, .rail__item'));
  const scrim = document.getElementById('scrim');
  const sheet = document.getElementById('sheet');
  const sheetBody = document.getElementById('sheetBody');
  const sheetTitle = document.getElementById('sheetTitle');
  const sheetKicker = document.getElementById('sheetKicker');
  const sheetClose = document.getElementById('sheetClose');
  const toastEl = document.getElementById('toast');
  const eyeBtn = document.getElementById('eyeBtn');

  const totalBalanceEl = document.getElementById('totalBalance');
  const availableBalanceEl = document.getElementById('availableBalance');
  const acctStripEl = document.getElementById('acctStrip');
  const accountsRowsEl = document.getElementById('accountsRows');
  const activityListEl = document.getElementById('activityList');

  const profileNameEl = document.getElementById('profileName');
  const profileMetaEl = document.getElementById('profileMeta');
  const profileAvatarEl = document.getElementById('profileAvatar');
  const headerAvatarEl = document.getElementById('headerAvatar');
  const lastLoginMetaEl = document.getElementById('lastLoginMeta');
  const passwordMetaEl = document.getElementById('passwordMeta');
  const pinMetaEl = document.getElementById('pinMeta');

  const supportOverlay = document.getElementById('supportOverlay');
  const supportCenterScreen = document.getElementById('supportCenterScreen');
  const supportChatScreen = document.getElementById('supportChatScreen');
  const supportScrollEl = document.getElementById('supportScroll');
  const supportGreetingEl = document.getElementById('supportGreeting');
  const supportHeroStatusEl = document.getElementById('supportHeroStatus');
  const supportPillStatusEl = document.getElementById('supportPillStatus');
  const supportRecentListEl = document.getElementById('supportRecentList');
  const supportFaqTabsEl = document.getElementById('supportFaqTabs');
  const supportFaqListEl = document.getElementById('supportFaqList');
  const supportCatSheetEl = document.getElementById('supportCatSheet');
  const supportCatScrimEl = document.getElementById('supportCatScrim');
  const supportCatCloseEl = document.getElementById('supportCatClose');
  const supportSheetStatusEl = document.getElementById('supportSheetStatus');
  const supportChatBodyEl = document.getElementById('supportChatBody');
  const supportChatMessagesEl = document.getElementById('supportChatMessages');
  const supportIntroTextEl = document.getElementById('supportIntroText');
  const supportTypingEl = document.getElementById('supportTyping');
  const supportSuggestEl = document.getElementById('supportSuggest');
  const supportChatCategoryEl = document.getElementById('supportChatCategory');
  const supportChatStatusEl = document.getElementById('supportChatStatus');
  const supportChatInputEl = document.getElementById('supportChatInput');
  const supportChatFormEl = document.getElementById('supportChatForm');
  const supportSendBtnEl = document.getElementById('supportSendBtn');
  const supportChatErrorEl = document.getElementById('supportChatError');
  const supportTileBadgeEl = document.getElementById('supportTileBadge');

  [supportGreetingEl, supportHeroStatusEl, supportPillStatusEl, supportChatStatusEl,
    supportSheetStatusEl, supportChatCategoryEl, supportIntroTextEl].forEach((el) => {
    if (el) el.setAttribute('data-i18n-skip', '');
  });

  let lastFocus = null;
  let toastTimer = 0;
  let activeSheet = null;
  let syncingLanguage = false;

  // ------------------------------------------------------------------ utils

  const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[c]);

  const i18nText = (key, vars, fallback) => (window.FBi18n ? FBi18n.t(key, vars) : fallback);
  const i18nCount = (key, count, fallback) => (window.FBi18n ? FBi18n.n(key, count) : fallback);
  const i18nTranslate = (text) => (window.FBi18n ? FBi18n.translate(text) : text);
  const i18nNumber = (value) => (window.FBi18n
    ? FBi18n.number(value)
    : Number(value || 0).toLocaleString('en-US'));
  const i18nMonth = (iso) => (window.FBi18n
    ? FBi18n.monthShort(iso)
    : new Date(iso).toLocaleDateString('en-US', { month: 'short' }));

  const usd = (cents) => {
    const value = Number(cents || 0);
    if (window.FBi18n) return FBi18n.money(value);
    return value.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  };

  const money = (cents) => {
    const value = Number(cents || 0);
    return (value < 0 ? '−' : '') + usd(Math.abs(value));
  };

  const signedMoney = (cents) => {
    const value = Number(cents || 0);
    return (value > 0 ? '+' : value < 0 ? '−' : '') + usd(Math.abs(value));
  };

  const initials = (name) => {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return 'FB';
    return (parts[0][0] + (parts[1] ? parts[1][0] : parts[0][1] || '')).toUpperCase();
  };

  const accountNumberLabel = (value) => String(value || '')
    .replace(/\D/g, '')
    .replace(/(\d{4})(?=\d)/g, '$1 ');

  function avatarContent(name) {
    if (state.user && state.user.hasAvatar) {
      const version = encodeURIComponent(state.user.avatarUpdatedAt || '1');
      return `<img src="/api/customer/avatar?v=${version}" alt="">`;
    }
    return esc(initials(name));
  }

  const typeInfo = {
    checking: { label: 'Checking', acct: 'acct--checking', rowIc: '', icon: 'i-card', short: 'CH' },
    savings: { label: 'Savings', acct: 'acct--savings', rowIc: 'row__ic--green', icon: 'i-chart', short: 'SV' },
    card: { label: 'Credit card', acct: 'acct--card', rowIc: 'row__ic--navy', icon: 'i-card', short: 'CC' },
  };

  const kindOf = (type) => typeInfo[type] || typeInfo.checking;

  const cardBrandLabel = (brand) => ({
    visa: 'Visa',
    mastercard: 'Mastercard',
    amex: 'American Express',
    discover: 'Discover',
    other: 'Card',
  }[brand] || 'Card');

  const CARD_BRANDS = ['visa', 'mastercard', 'amex', 'discover', 'other'];

  const palette = [
    ['#fdf0e3', '#a9611a'],
    ['#e6f7f0', '#0b7a5c'],
    ['#eaf2fe', '#1b5fa8'],
    ['#f0eefb', '#5a45b8'],
    ['#fdecef', '#b02a44'],
    ['#e7f7f4', '#0b7a6b'],
  ];

  function colorsFor(name) {
    let hash = 0;
    const text = String(name || '');
    for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) % 9973;
    const pair = palette[hash % palette.length];
    return { ic: pair[0], icTx: pair[1] };
  }

  function dollarsToCents(raw) {
    const text = String(raw == null ? '' : raw).replace(/[$,\s]/g, '').replace(/[−–]/g, '-');
    if (!text) return null;
    if (!/^-?\d*(\.\d{0,2})?$/.test(text)) return null;
    const value = Number.parseFloat(text);
    return Number.isFinite(value) ? Math.round(value * 100) : null;
  }

  const centsToInput = (cents) => (Number(cents || 0) / 100).toFixed(2);

  function whenLabel(iso) {
    if (window.FBi18n) return FBi18n.whenLabel(iso);
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const now = new Date();
    const time = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    const sameDay = date.toDateString() === now.toDateString();
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (sameDay) return `Today · ${time}`;
    if (date.toDateString() === yesterday.toDateString()) return `Yesterday · ${time}`;
    return `${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} · ${time}`;
  }

  function dayGroup(iso) {
    if (window.FBi18n) return FBi18n.dayGroup(iso);
    if (!iso) return 'Recent';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return 'Recent';
    const now = new Date();
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (date.toDateString() === now.toDateString()) return 'Today';
    if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function dateOnly(iso) {
    if (window.FBi18n) return FBi18n.dateOnly(iso);
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function dateInputValue(iso) {
    const date = iso ? new Date(iso) : new Date();
    if (Number.isNaN(date.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function inDays(days) {
    const date = new Date();
    date.setDate(date.getDate() + days);
    return dateInputValue(date.toISOString());
  }

  function memberSince(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return String(date.getFullYear());
  }

  const unreadCount = () => state.notifications.filter((n) => !n.read).length;
  const openTickets = () => state.support.filter((t) => t.status !== 'closed').length;
  const pendingDeposits = () => state.deposits.filter((d) => d.status === 'pending').length;
  const cashAccounts = () => state.accounts.filter((a) => a.type !== 'card' && a.status === 'active');
  const activeCash = cashAccounts;

  // -------------------------------------------------------------------- api

  class ApiFailure extends Error {}

  async function api(path, options = {}) {
    const opts = {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
      ...options,
    };
    if (opts.body !== undefined && typeof opts.body !== 'string') {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    let response;
    try {
      response = await fetch(path, opts);
    } catch (err) {
      throw new ApiFailure('Cannot reach the server. Check your connection and try again.');
    }
    let data = null;
    try {
      data = await response.json();
    } catch (err) {
      data = null;
    }
    if (!response.ok) {
      if (response.status === 401) {
        window.location.href = '/login';
        throw new ApiFailure('Your session ended. Sign in again.');
      }
      throw new ApiFailure((data && data.error) || 'Something went wrong. Try again.');
    }
    return data || {};
  }

  async function loadOverview() {
    const data = await api('/api/customer/overview');
    state.user = data.user;
    state.accounts = data.accounts || [];
    state.transactions = data.transactions || [];
    state.totals = data.totals || state.totals;
    state.payees = data.payees || [];
    state.scheduled = data.scheduled || [];
    state.wires = data.wires || [];
    state.beneficiaries = data.beneficiaries || [];
    state.cardRequest = data.cardRequest || null;
    state.loans = data.loans || [];
    state.notifications = data.notifications || [];
    state.support = data.support || [];
    state.supportOnline = Boolean(data.supportOnline);
    state.supportUnread = Number(data.supportUnread || 0);
    state.deposits = data.deposits || [];
    state.externalAccounts = data.externalAccounts || [];
    state.budgets = data.budgets || [];
    state.redemptions = data.redemptions || [];
    state.recentRecipients = data.recentRecipients || [];
    state.offers = data.offers || [];
    state.loginEvents = data.loginEvents || [];
    state.sessions = data.sessions || [];
    state.spending = data.spending || state.spending;
    state.loading = false;
  }

  // ---------------------------------------------------------------- render

  const accountById = (id) => state.accounts.find((a) => a.id === Number(id)) || null;
  const payeeById = (id) => state.payees.find((p) => p.id === Number(id)) || null;
  const beneficiaryById = (id) => state.beneficiaries.find((b) => b.id === Number(id)) || null;

  const isFrozen = (account) => account && account.status !== 'active';
  const accountAvailable = (account) => {
    if (!account) return 0;
    if (account.availableCents != null) return Number(account.availableCents) || 0;
    return Math.max(0, Number(account.balanceCents || 0) - Number(account.heldCents || 0));
  };

  function accountFoot(a) {
    if (a.type === 'card') {
      const limit = Number(a.creditLimitCents || 0);
      return `Available credit <span class="amount">${usd(Math.max(0, limit + Number(a.balanceCents || 0)))}</span>`;
    }
    const held = Number(a.heldCents || 0);
    if (a.type === 'savings') {
      const meta = a.meta ? `<span data-i18n-skip>${esc(a.meta)}</span>` : 'Savings';
      return `${meta}${held > 0 ? ` · <span class="amount">${usd(held)}</span> pending` : ''}`;
    }
    return `Available <span class="amount">${usd(Math.max(0, accountAvailable(a)))}</span>${held > 0 ? ` · <span class="amount">${usd(held)}</span> pending` : ''}`;
  }

  function accountStatusBadge(a) {
    if (a.status === 'frozen') return ' <span class="badge">Frozen</span>';
    if (a.status === 'closed') return ' <span class="badge">Closed</span>';
    return '';
  }

  function renderHeader() {
    if (state.loading) return;
    totalBalanceEl.textContent = usd(state.totals.totalCents);
    availableBalanceEl.textContent = usd(state.totals.availableCents);
  }

  function renderProfile() {
    if (!state.user) return;
    const name = state.user.name || 'Customer';
    const since = memberSince(state.user.createdAt);
    [profileAvatarEl, headerAvatarEl].forEach((el) => {
      if (el) el.innerHTML = avatarContent(name);
    });
    if (profileNameEl) profileNameEl.textContent = name;
    if (profileMetaEl) {
      profileMetaEl.textContent = since
        ? i18nText('memberSince', { year: since, email: state.user.email }, `Member since ${since} · ${state.user.email}`)
        : state.user.email;
    }
    if (lastLoginMetaEl) {
      lastLoginMetaEl.textContent = state.user.lastLoginAt
        ? i18nText('lastSignIn', { when: whenLabel(state.user.lastLoginAt) }, `Last sign-in ${whenLabel(state.user.lastLoginAt)}`)
        : 'Last sign-in —';
    }
    if (passwordMetaEl) {
      passwordMetaEl.textContent = state.user.mustChangePassword
        ? 'Temporary password — change it now'
        : 'Update your sign-in password';
    }
    if (pinMetaEl) {
      pinMetaEl.textContent = state.user.pinSet
        ? 'Required every time money moves'
        : 'Create a PIN for money movements';
    }
    const detailsMeta = document.getElementById('detailsMeta');
    if (detailsMeta) {
      const cityLine = [state.user.city, state.user.state].filter(Boolean).join(', ');
      detailsMeta.textContent = cityLine || 'Name, address, contact';
    }
    const linkedMeta = document.getElementById('linkedMeta');
    if (linkedMeta) {
      linkedMeta.textContent = state.externalAccounts.length
        ? i18nCount('linked', state.externalAccounts.length, `${state.externalAccounts.length} linked`)
        : 'Link an external account';
    }
    const depositMeta = document.getElementById('depositMeta');
    if (depositMeta) {
      const pending = pendingDeposits();
      depositMeta.textContent = pending
        ? i18nCount('pendingDeposits', pending, `${pending} pending`)
        : 'Submit a check';
    }
    const alertMeta = document.getElementById('alertMeta');
    if (alertMeta) {
      const unread = unreadCount();
      alertMeta.textContent = unread ? i18nCount('unread', unread, `${unread} unread`) : 'All caught up';
    }
    const supportMeta = document.getElementById('supportMeta');
    if (supportMeta) {
      const open = openTickets();
      supportMeta.textContent = open
        ? i18nCount('openRequests', open, `${open} open request${open === 1 ? '' : 's'}`)
        : 'Contact customer support';
    }
    const hideToggle = document.getElementById('hideBalancesToggle');
    if (hideToggle) hideToggle.checked = Boolean(state.user.hideBalances);
    const alertsToggle = document.getElementById('activityAlertsToggle');
    if (alertsToggle) alertsToggle.checked = Boolean(state.user.activityAlerts);
    const ping = document.getElementById('alertPing');
    if (ping) ping.style.display = unreadCount() ? '' : 'none';
  }

  function renderAccounts() {
    if (state.loading) return;

    if (acctStripEl) {
      if (!state.accounts.length) {
        acctStripEl.innerHTML = `
          <div class="empty-card">
            <p>You do not have an account yet.</p>
            <p class="fine">Your account will appear here once it is opened.</p>
            <button class="btn btn--primary" type="button" data-sheet="support">Contact support</button>
          </div>`;
      } else {
        acctStripEl.innerHTML = state.accounts.map((a) => {
          const info = kindOf(a.type);
          return `
            <article class="acct ${info.acct}${isFrozen(a) ? ' acct--frozen' : ''}">
              <div class="acct__top">
                <span class="acct__name"><span data-i18n-skip>${esc(a.name)}</span>${accountStatusBadge(a)}</span>
                <span class="acct__num">${esc(accountNumberLabel(a.accountNumber))}</span>
              </div>
              <p class="acct__bal amount">${money(a.balanceCents)}</p>
              <div class="acct__foot">
                <span>${accountFoot(a)}</span>
                <button class="acct__link" data-sheet="accounts">Details</button>
              </div>
            </article>`;
        }).join('');
      }
    }

    if (accountsRowsEl) {
      if (!state.accounts.length) {
        accountsRowsEl.innerHTML = '<li><p class="empty">No accounts yet. <button class="link" type="button" data-sheet="support">Contact support</button></p></li>';
      } else {
        accountsRowsEl.innerHTML = state.accounts.map((a) => {
          const info = kindOf(a.type);
          return `
            <li>
              <button class="row" data-sheet="accounts">
                <span class="row__ic ${info.rowIc}"><svg class="icon"><use href="#${info.icon}"/></svg></span>
                <span class="row__main">
                  <span class="row__name" data-i18n-skip>${esc(a.name)}</span>
                  <span class="row__meta">${esc(accountNumberLabel(a.accountNumber))}${a.meta ? ' · ' + esc(a.meta) : ''}${accountStatusBadge(a)}</span>
                </span>
                <span class="row__amt amount">${money(a.balanceCents)}</span>
                <svg class="icon row__chev"><use href="#i-chevron"/></svg>
              </button>
            </li>`;
        }).join('');
      }
    }
  }

  function txnRow(t) {
    const credit = Number(t.amountCents) > 0;
    const colors = colorsFor(t.description);
    const party = t.counterparty
      ? i18nText(
        credit ? 'fromName' : 'toName',
        { name: t.counterparty },
        `${credit ? 'From' : 'To'} ${t.counterparty}`,
      )
      : '';
    return `
      <li>
        <button class="txn" data-txn data-id="${t.id}">
          <span class="txn__ic" style="--ic:${colors.ic};--ic-tx:${colors.icTx}">${esc(initials(t.description))}</span>
          <span class="txn__main">
            <span class="txn__name" data-i18n-skip>${esc(t.description)}</span>
            <span class="txn__meta">${party ? esc(party) + ' · ' : ''}${esc(t.category || 'General')} · ${t.status === 'pending' ? '<span class="badge">Pending</span>' : esc(whenLabel(t.occurredAt))}</span>
          </span>
          <span class="txn__amt ${credit ? 'txn__amt--credit' : ''} amount">${signedMoney(t.amountCents)}</span>
        </button>
      </li>`;
  }

  function filteredTransactions() {
    const f = state.filter;
    const q = f.q.trim().toLowerCase();
    return state.transactions.filter((t) => {
      if (f.accountId && String(t.accountId) !== String(f.accountId)) return false;
      if (f.category && t.category !== f.category) return false;
      if (q) {
        const hay = `${t.description} ${t.category} ${t.reference}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function renderActivity() {
    if (!activityListEl || state.loading) return;
    const rows = filteredTransactions();
    const active = state.filter.accountId || state.filter.category || state.filter.q.trim();
    const bar = active
      ? `<p class="fine">Filtered${state.filter.accountId ? ` · ${esc((accountById(state.filter.accountId) || {}).name || '')}` : ''}${state.filter.category ? ` · ${esc(state.filter.category)}` : ''}${state.filter.q.trim() ? ` · “${esc(state.filter.q.trim())}”` : ''} · <button class="link" data-action="clear-filter">Clear</button></p>`
      : '';
    if (!rows.length) {
      activityListEl.innerHTML = `${bar}<p class="empty">${active ? 'No transactions match this filter.' : 'No transactions yet.'}</p>`;
      return;
    }
    const groups = [];
    rows.slice(0, 40).forEach((t) => {
      const name = dayGroup(t.occurredAt);
      let group = groups.find((g) => g.name === name);
      if (!group) {
        group = { name, items: [] };
        groups.push(group);
      }
      group.items.push(t);
    });
    activityListEl.innerHTML = bar + groups.map((g) => `
      <p class="group">${esc(g.name)}</p>
      <ul class="txns">${g.items.map(txnRow).join('')}</ul>
    `).join('');
  }

  function spendingByCategory() {
    const map = new Map();
    state.spending.categories.forEach((row) => map.set(row.category, row.spentCents));
    return map;
  }

  function categoriesInUse() {
    const set = new Set(state.transactions.map((t) => t.category).filter(Boolean));
    state.budgets.forEach((b) => set.add(b.category));
    return [...set].sort();
  }

  function renderSpending() {
    const totalEl = document.getElementById('spendTotal');
    const budgetEl = document.getElementById('spendBudget');
    const barsEl = document.getElementById('spendBars');
    if (!totalEl || !barsEl) return;
    const totalLimit = state.budgets.reduce((sum, b) => sum + Number(b.limitCents || 0), 0);
    totalEl.textContent = usd(state.spending.totalCents);
    budgetEl.textContent = totalLimit ? usd(totalLimit) : 'no set';
    const byCategory = spendingByCategory();
    const rows = state.budgets.slice(0, 5);
    if (!rows.length) {
      barsEl.innerHTML = '<p class="empty">Set budgets in Plan to see this chart.</p>';
      return;
    }
    const max = Math.max(...rows.map((b) => (Number(b.limitCents) || 1)), 1);
    barsEl.innerHTML = rows.map((b) => {
      const pct = Math.min(100, Math.round(((byCategory.get(b.category) || 0) / (Number(b.limitCents) || max)) * 100));
      return `<div class="bar"><div class="bar__track"><span style="height:${Math.max(2, pct)}%"></span></div><span class="bar__label">${esc(b.category)}</span></div>`;
    }).join('');
    barsEl.setAttribute('aria-label', rows.map((b) => `${b.category} ${usd(byCategory.get(b.category) || 0)} of ${usd(b.limitCents)}`).join(', '));
  }

  function renderRecentSends() {
    const el = document.getElementById('recentSends');
    if (!el) return;
    const recipients = state.recentRecipients.slice(0, 3);
    const buttons = recipients.map((r) => `
      <button class="recent" data-sheet="send" data-email="${esc(r.email)}" data-name="${esc(r.name)}">
        <span class="avatar avatar--sm" style="--av:#e8eefb;--av-tx:#2a4d8f">${esc(initials(r.name))}</span>
        <span>${esc(String(r.name || '').split(' ')[0] || r.name)}</span>
      </button>`).join('');
    el.innerHTML = `${buttons}
      <button class="recent" data-sheet="send">
        <span class="recent__add"><svg class="icon"><use href="#i-plus"/></svg></span>
        <span>New</span>
      </button>`;
  }

  function renderPayees() {
    const el = document.getElementById('payeeRows');
    if (!el) return;
    if (!state.payees.length) {
      el.innerHTML = '<li><p class="empty">No payees yet. Add one to pay bills.</p></li>';
      return;
    }
    el.innerHTML = state.payees.map((p) => {
      const colors = colorsFor(p.name);
      return `
        <li>
          <div class="row row--static">
            <span class="row__ic row__ic--soft" style="--av:${colors.ic};--av-tx:${colors.icTx}">${esc(initials(p.name))}</span>
            <span class="row__main">
              <span class="row__name" data-i18n-skip>${esc(p.name)}</span>
              <span class="row__meta">${esc(p.category)} · ${p.autopay ? 'Auto-pay on' : 'Auto-pay off'}${p.accountRef ? ' · ' + esc(p.accountRef) : ''}</span>
            </span>
            <button class="pill" data-sheet="pay" data-payee-id="${p.id}">Pay</button>
            <button class="link" data-sheet="payee-form" data-id="${p.id}" aria-label="Edit ${esc(p.name)}">Edit</button>
          </div>
        </li>`;
    }).join('');
  }

  function renderScheduled() {
    const el = document.getElementById('scheduledRows');
    if (!el) return;
    if (!state.scheduled.length) {
      el.innerHTML = '<li><p class="empty">No scheduled payments.</p></li>';
      return;
    }
    el.innerHTML = state.scheduled.map((s) => {
      const account = accountById(s.accountId);
      return `
        <li>
          <div class="row row--static">
            <span class="row__ic"><svg class="icon"><use href="#i-calendar"/></svg></span>
            <span class="row__main">
              <span class="row__name" data-i18n-skip>${esc(s.payeeName)}</span>
              <span class="row__meta">${esc(dateOnly(s.nextDate))} · ${s.cadence === 'monthly' ? 'Monthly' : 'One time'}${account ? ' · ' + esc(account.name) : ''}</span>
            </span>
            <span class="row__amt amount">${usd(s.amountCents)}</span>
            <button class="link" data-action="delete-scheduled" data-id="${s.id}" aria-label="Cancel ${esc(s.payeeName)}">Cancel</button>
          </div>
        </li>`;
    }).join('');
  }

  function renderWires() {
    const el = document.getElementById('wireRows');
    if (!el) return;
    if (!state.wires.length) {
      el.innerHTML = '<li><p class="empty">No transfers yet.</p></li>';
      return;
    }
    const label = { pending: 'Pending', sent: 'Sent', declined: 'Declined', cancelled: 'Cancelled' };
    el.innerHTML = state.wires.map((w) => `
      <li>
        <div class="row row--static">
          <span class="row__ic"><svg class="icon"><use href="#i-swap"/></svg></span>
          <span class="row__main">
            <span class="row__name"><span data-i18n-skip>${esc(w.recipientName)}</span> <span class="badge">${label[w.status] || w.status}</span></span>
            <span class="row__meta">${esc(w.bankName)} ••${esc(w.accountLast4)} · ${esc(whenLabel(w.createdAt))}</span>
            ${w.purpose ? `<span class="row__meta" data-i18n-skip>${esc(w.purpose)}</span>` : ''}
          </span>
          <span class="row__amt amount">${usd(w.amountCents)}</span>
          ${w.status === 'pending' ? `<button class="link" data-action="cancel-wire" data-id="${w.id}">Cancel</button>` : ''}
        </div>
      </li>`).join('');
  }

  function renderLoans() {
    const el = document.getElementById('loanRows');
    if (!el) return;
    if (!state.loans.length) {
      el.innerHTML = '<li><p class="empty">No loans yet. Borrow money when you need it and repay monthly.</p></li>';
      return;
    }
    const label = {
      pending: 'Pending', approved: 'Active', declined: 'Not completed',
      cancelled: 'Cancelled', repaid: 'Repaid',
    };
    el.innerHTML = state.loans.map((l) => {
      const open = l.status === 'approved';
      const meta = `${usd(l.principalCents)} over ${l.termMonths} months · ${usd(l.monthlyPaymentCents)}/month`;
      return `
      <li>
        <div class="row row--static">
          <span class="row__ic"><svg class="icon"><use href="#i-cash"/></svg></span>
          <span class="row__main">
            <span class="row__name"><span data-i18n-skip>${esc(l.purpose || 'Loan')}</span> <span class="badge">${label[l.status] || l.status}</span></span>
            <span class="row__meta">${meta}</span>
            ${open ? `<span class="row__meta">Balance ${usd(l.balanceCents)}${l.nextDueAt ? ` · next payment ${dateOnly(l.nextDueAt)}` : ''}</span>` : ''}
          </span>
          <span class="row__amt amount">${usd(open ? l.balanceCents : l.principalCents)}</span>
          ${open ? `<button class="link" data-sheet="loan-repay" data-id="${l.id}">Repay</button>` : ''}
          ${l.status === 'pending' ? `<button class="link" data-action="cancel-loan" data-id="${l.id}">Cancel</button>` : ''}
        </div>
      </li>`;
    }).join('');
  }

  function renderPlan() {
    const totalLimit = state.budgets.reduce((sum, b) => sum + Number(b.limitCents || 0), 0);
    const spent = state.spending.totalCents;
    const pct = totalLimit ? Math.min(100, Math.round((spent / totalLimit) * 100)) : 0;
    const ring = document.getElementById('budgetRing');
    if (ring) ring.style.setProperty('--pct', String(pct));
    const spentEl = document.getElementById('budgetSpent');
    if (spentEl) spentEl.textContent = usd(spent);
    const limitEl = document.getElementById('budgetLimit');
    if (limitEl) limitEl.textContent = totalLimit ? usd(totalLimit) : 'no budget';
    const copy = document.getElementById('budgetCopy');
    if (copy) {
      const now = new Date();
      const daysLeft = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate() - now.getDate();
      let chip = '';
      let message = 'Set category limits to track spending from your transactions.';
      if (totalLimit) {
        const over = spent > totalLimit;
        chip = `<span class="chip ${over ? 'chip--red' : 'chip--green'}">${over ? 'Over budget' : pct > 85 ? 'Close to limit' : 'On track'}</span>`;
        message = over
          ? `You have used ${pct}% of ${usd(totalLimit)}. ${daysLeft} day${daysLeft === 1 ? '' : 's'} left this month.`
          : `You have used ${pct}% of ${usd(totalLimit)} with ${daysLeft} day${daysLeft === 1 ? '' : 's'} left.`;
      }
      copy.innerHTML = `${chip}<h2>Monthly budget</h2><p>${message}</p><button class="link" data-sheet="budget-form">Edit budgets</button>`;
    }

    const cats = document.getElementById('budgetCats');
    if (cats) {
      if (!state.budgets.length) {
        cats.innerHTML = '<li><p class="empty">No category budgets yet.</p></li>';
      } else {
        const byCategory = spendingByCategory();
        cats.innerHTML = state.budgets.map((b) => {
          const used = byCategory.get(b.category) || 0;
          const width = b.limitCents ? Math.min(100, Math.round((used / b.limitCents) * 100)) : 0;
          return `
            <li>
              <div class="cats__top"><span data-i18n-skip>${esc(b.category)}</span><span><b class="amount">${usd(used)}</b> / <span class="amount">${usd(b.limitCents)}</span></span></div>
              <div class="meter"><span style="width:${width}%"></span></div>
            </li>`;
        }).join('');
      }
    }

    const bills = document.getElementById('billList');
    if (bills) {
      if (!state.scheduled.length) {
        bills.innerHTML = '<li><p class="empty">Nothing scheduled.</p></li>';
      } else {
        bills.innerHTML = state.scheduled.slice(0, 6).map((s) => {
          const date = new Date(s.nextDate);
          const day = String(date.getDate()).padStart(2, '0');
          const month = i18nMonth(s.nextDate);
          return `
            <li>
              <span class="date-chip"><b>${day}</b>${month}</span>
              <span class="row__main">
                <span class="row__name" data-i18n-skip>${esc(s.payeeName)}</span>
                <span class="row__meta">${s.cadence === 'monthly' ? 'Monthly' : 'One time'} · from ${esc((accountById(s.accountId) || {}).name || 'account')}</span>
              </span>
              <span class="row__amt amount">${usd(s.amountCents)}</span>
            </li>`;
        }).join('');
      }
    }

    const savings = state.accounts
      .filter((a) => a.type === 'savings' && a.status !== 'closed')
      .reduce((sum, a) => sum + Number(a.balanceCents || 0), 0);
    const goal = Number(state.user.savingsGoalCents || 0);
    const goalPct = goal ? Math.min(100, Math.round((savings / goal) * 100)) : 0;
    const goalBal = document.getElementById('goalBalance');
    if (goalBal) goalBal.textContent = usd(savings);
    const goalNote = document.getElementById('goalNote');
    if (goalNote) {
      goalNote.innerHTML = goal
        ? `of <span class="amount">${usd(goal)}</span> goal · ${goalPct}% funded`
        : 'Set a savings target to track progress.';
    }
    const meter = document.getElementById('goalMeter');
    if (meter) meter.style.width = `${goalPct}%`;
  }

  function renderOffers() {
    const points = Number((state.user && state.user.rewardPoints) || 0);
    const pointsEl = document.getElementById('rewardsPoints');
    if (pointsEl) pointsEl.textContent = i18nNumber(points);
    const valueEl = document.getElementById('rewardsValue');
    if (valueEl) valueEl.textContent = usd(Math.floor(points * 100 / 80));

    const list = document.getElementById('offerList');
    if (list) {
      list.innerHTML = state.offers.map((offer) => `
        <li class="offer">
          <span class="offer__logo" style="--ic:${offer.tint};--ic-tx:${offer.ink}">${esc(offer.mark)}</span>
          <span class="offer__main">
            <span class="offer__name">${esc(offer.merchant)}</span>
            <span class="offer__desc">${esc(offer.description)}</span>
          </span>
          <button class="pill pill--outline${offer.activated ? ' is-on' : ''}" data-action="toggle-offer" data-key="${esc(offer.key)}" aria-pressed="${offer.activated ? 'true' : 'false'}">${offer.activated ? 'Activated' : 'Activate'}</button>
        </li>`).join('');
    }
    const count = document.getElementById('offerCount');
    if (count) {
      const openOffers = state.offers.filter((o) => !o.activated).length;
      count.textContent = i18nCount('offersAvailable', openOffers, `${openOffers} available`);
    }

    const card = state.accounts.find((a) => a.type === 'card');
    const cardBody = document.getElementById('cardBody');
    const cardStatus = document.getElementById('cardStatus');
    if (cardBody) {
      const request = state.cardRequest;
      if (!card) {
        if (cardStatus) cardStatus.textContent = '';
        if (request && request.status === 'pending') {
          cardBody.innerHTML = `
            <p class="empty">Your card request is processing.</p>
            <p class="goal__note">${esc(cardBrandLabel(request.brand))} card for <span data-i18n-skip>${esc(request.cardholderName)}</span> · ${esc(whenLabel(request.createdAt))}</p>
            <button class="btn btn--ghost btn--wide" style="margin-top:12px" data-action="cancel-card-request" data-id="${request.id}">Withdraw request</button>`;
        } else {
          const declined = request && request.status === 'declined';
          cardBody.innerHTML = `
            <p class="empty">${declined ? 'Your last card request was not completed.' : 'No card yet.'}</p>
            <button class="btn btn--primary btn--wide" style="margin-top:12px" data-sheet="card-request">Request a card</button>`;
        }
      } else {
        const used = Math.max(0, -Number(card.balanceCents || 0));
        const limit = Number(card.creditLimitCents || 0);
        const pct = limit ? Math.min(100, Math.round((used / limit) * 100)) : 0;
        if (cardStatus) cardStatus.textContent = card.status === 'frozen' ? 'Locked' : 'Active';
        cardBody.innerHTML = `
          <div class="card-visual card-visual--${esc(card.cardBrand || 'other')}">
            <span class="card-visual__brand">${esc(cardBrandLabel(card.cardBrand))}</span>
            <span class="card-visual__num">•••• •••• •••• ${esc(card.last4)}</span>
            <span class="card-visual__holder" data-i18n-skip>${esc(card.cardholderName || state.user.name)}</span>
            <span class="card-visual__exp">${esc(card.cardExpiry || '—')}</span>
          </div>
          <p class="offer__desc" data-i18n-skip>${esc(card.name)}${card.meta ? ' · ' + esc(card.meta) : ''}</p>
          ${limit
            ? `<div class="meter meter--lg"><span style="width:${pct}%"></span></div>
               <p class="goal__note"><span class="amount">${usd(used)}</span> of <span class="amount">${usd(limit)}</span> credit used</p>`
            : '<p class="goal__note">No credit line assigned yet.</p>'}
          <button class="btn ${card.status === 'frozen' ? 'btn--primary' : 'btn--ghost'} btn--wide" style="margin-top:12px" data-action="lock-card" data-id="${card.id}" data-locked="${card.status === 'frozen' ? 'false' : 'true'}">
            ${card.status === 'frozen' ? 'Unlock card' : 'Lock card'}
          </button>`;
      }
    }
  }

  function renderAll() {
    renderHeader();
    renderProfile();
    renderAccounts();
    renderActivity();
    renderSpending();
    renderRecentSends();
    renderPayees();
    renderScheduled();
    renderWires();
    renderLoans();
    renderPlan();
    renderOffers();
    renderSupportBadge();
  }

  // ----------------------------------------------------------------- sheet

  function openSheet(key, data) {
    if (key === 'support') {
      if (sheet.classList.contains('is-open')) closeSheet();
      openSupport('center');
      return;
    }
    const build = templates[key];
    if (!build) return;
    activeSheet = { key, data: data || {} };
    openSheetContent(build(data || {}));
  }

  function refreshSheet() {
    if (!activeSheet) return;
    const build = templates[activeSheet.key];
    if (build) openSheetContent(build(activeSheet.data));
  }

  function openSheetContent(conf) {
    lastFocus = document.activeElement;
    sheetKicker.textContent = conf.kicker || '';
    sheetTitle.removeAttribute('data-i18n-skip');
    sheetTitle.textContent = conf.title || '';
    sheetBody.innerHTML = conf.body || '';
    sheetBody.scrollTop = 0;

    sheet.classList.add('is-open');
    scrim.classList.add('is-open');
    sheet.setAttribute('aria-hidden', 'false');
    body.classList.add('sheet-open');

    sheetClose.focus({ preventScroll: true });
  }

  function closeSheet() {
    if (!sheet.classList.contains('is-open')) return;
    sheet.classList.remove('is-open');
    scrim.classList.remove('is-open');
    sheet.setAttribute('aria-hidden', 'true');
    body.classList.remove('sheet-open');
    activeSheet = null;
    if (lastFocus && typeof lastFocus.focus === 'function') {
      lastFocus.focus({ preventScroll: true });
    }
    lastFocus = null;
  }

  function toast(message) {
    toastEl.textContent = message;
    toastEl.classList.add('is-on');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toastEl.classList.remove('is-on'), 2800);
  }

  function toggleMoney(force) {
    const hidden = typeof force === 'boolean' ? force : body.classList.toggle('hide-money');
    if (typeof force === 'boolean') body.classList.toggle('hide-money', force);
    const icon = document.getElementById('eyeUse');
    if (icon) icon.setAttribute('href', hidden ? '#i-eye-off' : '#i-eye');
    eyeBtn.setAttribute('aria-pressed', String(hidden));
    eyeBtn.setAttribute('aria-label', hidden ? 'Show balances' : 'Hide balances');
  }

  function showScreen(name) {
    const target = document.getElementById(`screen-${name}`);
    if (!target) return;

    if (supportUi.open) closeSupport({ restoreFocus: false });
    screens.forEach((screen) => screen.classList.toggle('is-active', screen === target));
    tabs.forEach((tab) => {
      const on = tab.dataset.screen === name;
      tab.classList.toggle('is-active', on);
      if (on) tab.setAttribute('aria-current', 'page');
      else tab.removeAttribute('aria-current');
    });

    closeSheet();
    window.scrollTo(0, 0);
  }

  function setFormError(form, message) {
    let box = form.querySelector('.form-error');
    if (!box) {
      box = document.createElement('p');
      box.className = 'form-error';
      box.setAttribute('role', 'alert');
      form.insertBefore(box, form.querySelector('.form-actions') || null);
    }
    box.textContent = message;
    box.hidden = false;
  }

  function clearFormError(form) {
    const box = form.querySelector('.form-error');
    if (box) box.hidden = true;
  }

  function showSuccess(title, text) {
    sheetBody.innerHTML = `
      <div class="success">
        <div class="success__ic" aria-hidden="true"><svg class="icon"><use href="#i-check"/></svg></div>
        <h3>${esc(title)}</h3>
        <p>${text}</p>
        <button class="btn btn--primary btn--wide" style="margin:0" data-close>Done</button>
      </div>`;
    sheetBody.scrollTop = 0;
  }

  function accountOptions(accounts, selected) {
    return accounts.map((a) => `
      <option value="${a.id}"${Number(selected) === a.id ? ' selected' : ''}>${esc(a.name)} ••${esc(a.last4)} — ${money(accountAvailable(a))}</option>`).join('');
  }

  function depositStatusLabel(status) {
    if (status === 'approved') return 'Cleared';
    if (status === 'rejected') return 'Not completed';
    if (status === 'pending') return 'Pending';
    return status;
  }

  function noAccountMessage() {
    return '<p class="fine" style="margin:8px 0 0">You need an active checking or savings account for this. <button class="link" type="button" data-sheet="support">Contact support</button> if you are waiting on one.</p>';
  }

  function payeeOptions(selected) {
    return state.payees.map((p) => `
      <option value="${p.id}"${Number(selected) === p.id ? ' selected' : ''}>${esc(p.name)} · ${esc(p.category)}</option>`).join('');
  }

  function pinField() {
    if (!state.user || !state.user.pinSet) {
      return `
        <div class="pin-callout">
          <span class="pin-callout__ic"><svg class="icon"><use href="#i-lock"/></svg></span>
          <span class="pin-callout__main">
            <strong>Set up your transaction PIN</strong>
            <span>Every transfer, payment and deposit needs your 4-digit PIN.</span>
            <button class="link" type="button" data-sheet="pin">Create a PIN</button>
          </span>
        </div>`;
    }
    return `
      <label class="field">
        <span>Transaction PIN</span>
        <input name="pin" inputmode="numeric" autocomplete="off" maxlength="4" minlength="4"
          pattern="[0-9]{4}" placeholder="4 digits" required aria-label="Transaction PIN">
      </label>
      <p class="fine" style="margin:-6px 0 14px">Your PIN confirms this movement. <button class="link" type="button" data-sheet="pin">Change PIN</button></p>`;
  }

  function requirePin(form, data) {
    if (!state.user || !state.user.pinSet) {
      setFormError(form, 'Create your transaction PIN before moving money.');
      return null;
    }
    const pin = String(data.pin || '').trim();
    if (!/^\d{4}$/.test(pin)) {
      setFormError(form, 'Enter your 4-digit transaction PIN.');
      return null;
    }
    return pin;
  }

  // --------------------------------------------------------------- sheets

  const templates = {
    loan: () => {
      const cash = activeCash();
      if (!cash.length) {
        return { kicker: 'Borrow money', title: 'Request a loan', body: noAccountMessage() };
      }
      return {
        kicker: 'Borrow money',
        title: 'Request a loan',
        body: `
          <form class="form" data-form="loan" novalidate>
            <label class="field">
              <span>Deposit to</span>
              <select name="accountId">${accountOptions(cash, cash[0].id)}</select>
            </label>
            <div class="field-row">
              <label class="field">
                <span>Amount</span>
                <div class="money-input">
                  <span aria-hidden="true">$</span>
                  <input name="amount" inputmode="decimal" autocomplete="off" placeholder="0.00" aria-label="Loan amount" required>
                </div>
              </label>
              <label class="field">
                <span>Term</span>
                <select name="termMonths">
                  <option value="6">6 months</option>
                  <option value="12" selected>12 months</option>
                  <option value="24">24 months</option>
                  <option value="36">36 months</option>
                </select>
              </label>
            </div>
            <label class="field">
              <span>Purpose</span>
              <input name="purpose" placeholder="What is the loan for?" autocomplete="off" maxlength="120" required>
            </label>
            <p class="fine" style="text-align:left">0% interest. Your monthly payment is the amount divided by the term. Funds are added to your account after the loan is set up.</p>
            <p class="form-error" role="alert" hidden></p>
            <button class="btn btn--primary" type="submit">Request loan</button>
          </form>`,
      };
    },

    'loan-repay': (data) => {
      const loan = state.loans.find((l) => l.id === Number((data || {}).id));
      if (!loan) {
        return { kicker: 'Loans', title: 'Loan payment', body: '<p class="empty">This loan is not available.</p>' };
      }
      const account = accountById(loan.accountId);
      return {
        kicker: 'Loans',
        title: 'Make a loan payment',
        body: `
          <div class="pin-callout">
            <span class="pin-callout__ic"><svg class="icon"><use href="#i-cash"/></svg></span>
            <span class="pin-callout__main">
              <strong>${usd(loan.balanceCents)} remaining</strong>
              <span>${esc(loan.purpose || 'Loan')} · ${usd(loan.monthlyPaymentCents)} monthly${loan.nextDueAt ? ` · next ${dateOnly(loan.nextDueAt)}` : ''}</span>
            </span>
          </div>
          <form class="form" data-form="loan-repay" novalidate>
            <input type="hidden" name="id" value="${loan.id}">
            <label class="field">
              <span>Pay from</span>
              <input value="${esc(account ? `${account.name} ${accountNumberLabel(account.accountNumber)}` : 'Linked account')}" disabled>
            </label>
            <label class="field">
              <span>Payment amount</span>
              <div class="money-input">
                <span aria-hidden="true">$</span>
                <input name="amount" inputmode="decimal" autocomplete="off" value="${(loan.monthlyPaymentCents / 100).toFixed(2)}" aria-label="Payment amount" required>
              </div>
            </label>
            <p class="form-error" role="alert" hidden></p>
            ${pinField()}
            <button class="btn btn--primary" type="submit">Pay ${usd(Math.min(loan.monthlyPaymentCents, loan.balanceCents))}</button>
            <p class="fine" data-i18n-skip>${esc(i18nText('loanRepayNote', { account: account ? account.name : i18nText('loanRepayAccount', {}, 'your account') }, `The payment comes out of ${account ? account.name : 'your account'} once it is processed.`))}</p>
          </form>`,
      };
    },

    accounts: () => ({
      kicker: 'Your money',
      title: 'All accounts',
      body: state.accounts.length ? `
        <ul class="accounts-list">
          ${state.accounts.map((a) => {
            const info = kindOf(a.type);
            return `
              <li>
                <span class="row__ic ${info.rowIc}"><svg class="icon" aria-hidden="true"><use href="#${info.icon}"/></svg></span>
                <span class="row__main">
                  <span class="row__name" data-i18n-skip>${esc(a.name)}</span>
                  <span class="row__meta">${esc(accountNumberLabel(a.accountNumber))} · ${esc(info.label)}${a.meta ? ' · ' + esc(a.meta) : ''}${accountStatusBadge(a)}</span>
                  <span class="row__meta"><button class="link" type="button" data-action="copy-account" data-number="${esc(a.accountNumber)}">Copy account number</button></span>
                </span>
                <span class="row__amt amount">${money(a.balanceCents)}</span>
              </li>`;
          }).join('')}
        </ul>
        ${state.accounts.some(isFrozen)
          ? '<p class="fine" style="margin:14px 0 0">Frozen accounts cannot send or receive money. You can lock or unlock your card yourself in Your card. <button class="link" type="button" data-sheet="support">Contact support</button> about a frozen account.</p>'
          : ''}
        <button class="btn btn--ghost btn--wide" style="margin-top:14px" type="button" data-sheet="support">Need another account?</button>
      ` : `<p class="empty">No accounts yet.</p>
        <button class="btn btn--primary btn--wide" type="button" data-sheet="support">Contact support</button>`,
    }),

    alerts: () => {
      const unread = unreadCount();
      return {
        kicker: 'Inbox',
        title: 'Alerts',
        body: state.notifications.length ? `
          ${unread ? '<button class="btn btn--ghost btn--wide" style="margin:0 0 12px" data-action="read-notifications">Mark all read</button>' : ''}
          <ul class="alerts">
            ${state.notifications.map((n) => `
              <li${n.read ? ' style="opacity:.6"' : ''}>
                <span class="alerts__dot" aria-hidden="true"></span>
                <span class="alerts__main">
                  <strong>${esc(i18nTranslate(n.title))}</strong>
                  <span>${esc(i18nTranslate(n.body))} · ${esc(whenLabel(n.createdAt))}</span>
                  ${n.read ? '' : `<button class="link" data-action="read-notification" data-id="${n.id}">Mark read</button>`}
                </span>
              </li>`).join('')}
          </ul>
          <p class="fine" style="margin:14px 0 0">Alerts come from your real account activity on this server.</p>
        ` : '<p class="empty">No alerts yet.</p>',
      };
    },

    transfer: () => {
      const cash = activeCash();
      if (cash.length < 2) {
        return {
          kicker: 'Between accounts',
          title: 'Transfer money',
          body: state.accounts.some((a) => a.type !== 'card' && isFrozen(a))
            ? '<p class="fine" style="margin:8px 0 0">One of your accounts is frozen, so it cannot send or receive money. <button class="link" type="button" data-sheet="support">Contact support</button> if you need it reopened.</p>'
            : '<p class="fine" style="margin:8px 0 0">Transfers move money between two of your accounts. You need a second active account first. <button class="link" type="button" data-sheet="support">Contact support</button> if you are waiting on one.</p>',
        };
      }
      return {
        kicker: 'Between accounts',
        title: 'Transfer money',
        body: `
          <form class="form" data-form="transfer" novalidate>
            <label class="field">
              <span>From</span>
              <select name="from">${accountOptions(cash, cash[0].id)}</select>
            </label>
            <label class="field">
              <span>To</span>
              <select name="to">${accountOptions(cash, cash[1].id)}</select>
            </label>
            <label class="field">
              <span>Amount</span>
              <div class="money-input">
                <span aria-hidden="true">$</span>
                <input name="amount" inputmode="decimal" autocomplete="off" placeholder="0.00" aria-label="Amount" required>
              </div>
            </label>
            ${pinField()}
            <button class="btn btn--primary" type="submit">Transfer money</button>
            <p class="fine">Transfers between your accounts are free. A transfer is pending until it clears.</p>
          </form>`,
      };
    },

    wire: (data) => {
      const cash = activeCash();
      if (!cash.length) {
        return { kicker: 'Send money', title: 'Transfer money', body: noAccountMessage() };
      }
      const selected = beneficiaryById((data || {}).beneficiaryId);
      const saved = selected || {
        name: '', bankName: '', accountType: 'checking', address: '',
        routingNumber: '', accountNumber: '', swiftCode: '',
      };
      const picker = state.beneficiaries.length ? `
        <div class="quick-transfer">
          <p class="quick-transfer__label">Quick transfer</p>
          <div class="quick-transfer__chips">
            ${state.beneficiaries.map((b) => `
              <button class="pill${selected && selected.id === b.id ? ' is-active' : ''}" type="button"
                data-sheet="wire" data-beneficiary-id="${b.id}">${esc(b.name)}</button>`).join('')}
            ${selected ? `<button class="link" type="button" data-action="remove-beneficiary" data-id="${selected.id}">Remove</button>` : ''}
          </div>
        </div>` : '';
      return {
        kicker: 'Send money',
        title: 'Transfer money',
        body: `
          ${picker}
          <form class="form" data-form="wire" novalidate>
            <input type="hidden" name="beneficiaryId" value="${selected ? selected.id : ''}">
            <label class="field">
              <span>From</span>
              <select name="accountId">${accountOptions(cash, cash[0].id)}</select>
            </label>
            <div class="field-row">
              <label class="field">
                <span>Recipient name</span>
                <input name="recipientName" value="${esc(saved.name)}" placeholder="Name on the receiving account" autocomplete="off" maxlength="80" required>
              </label>
              <label class="field">
                <span>Account type</span>
                <select name="accountType">
                  <option value="checking"${saved.accountType === 'checking' ? ' selected' : ''}>Checking</option>
                  <option value="savings"${saved.accountType === 'savings' ? ' selected' : ''}>Savings</option>
                </select>
              </label>
            </div>
            <label class="field">
              <span>Bank name</span>
              <input name="bankName" value="${esc(saved.bankName)}" placeholder="Receiving bank" autocomplete="off" maxlength="80" required>
            </label>
            <label class="field">
              <span>Recipient address</span>
              <input name="recipientAddress" value="${esc(saved.address)}" placeholder="Street, city, state, ZIP" autocomplete="off" maxlength="160">
            </label>
            <div class="field-row">
              <label class="field">
                <span>Routing number</span>
                <input name="routingNumber" value="${esc(saved.routingNumber)}" inputmode="numeric" placeholder="9 digits" autocomplete="off" maxlength="9" required>
              </label>
              <label class="field">
                <span>Account number</span>
                <input name="accountNumber" value="${esc(saved.accountNumber)}" inputmode="numeric" placeholder="Recipient account" autocomplete="off" maxlength="17" required>
              </label>
            </div>
            <div class="field-row">
              <label class="field">
                <span>Amount</span>
                <div class="money-input">
                  <span aria-hidden="true">$</span>
                  <input name="amount" inputmode="decimal" autocomplete="off" placeholder="0.00" aria-label="Amount" required>
                </div>
              </label>
              <label class="field">
                <span>SWIFT / BIC <em style="font-style:normal;color:#8d99ab">(optional)</em></span>
                <input name="swiftCode" value="${esc(saved.swiftCode)}" placeholder="For international banks" autocomplete="off" maxlength="20">
              </label>
            </div>
            <label class="field">
              <span>Purpose</span>
              <input name="purpose" placeholder="What is this transfer for?" autocomplete="off" maxlength="120">
            </label>
            ${selected ? '' : `
              <label class="check">
                <input type="checkbox" name="saveBeneficiary" value="1">
                <span>Save this recipient for next time</span>
              </label>`}
            <p class="form-error" role="alert" hidden></p>
            ${pinField()}
            <button class="btn btn--primary" type="submit">Send</button>
            <p class="fine">Transfers are processed securely. You can cancel a transfer while it is pending.</p>
          </form>`,
      };
    },

    'card-request': () => ({
      kicker: 'New card',
      title: 'Request a card',
      body: `
        <form class="form" data-form="card-request" novalidate>
          <label class="field">
            <span>Card</span>
            <select name="cardBrand">
              ${CARD_BRANDS.map((brand) => `<option value="${brand}">${esc(cardBrandLabel(brand))}</option>`).join('')}
            </select>
          </label>
          <label class="field">
            <span>Cardholder name</span>
            <input name="cardholderName" value="${esc(state.user ? state.user.name : '')}" autocomplete="off" maxlength="80">
          </label>
          <p class="fine">Only the cardholder name, brand, expiry and last four digits are stored. No full card number or security code is kept.</p>
          <p class="form-error" role="alert" hidden></p>
          <button class="btn btn--primary" type="submit">Send request</button>
        </form>`,
    }),

    send: (data) => {
      const cash = activeCash();
      if (!cash.length) {
        return { kicker: 'Person to person', title: 'Send money', body: noAccountMessage() };
      }
      return {
        kicker: 'Person to person',
        title: 'Send money',
        body: `
          <form class="form" data-form="send" novalidate>
            <label class="field">
              <span>From</span>
              <select name="accountId">${accountOptions(cash, cash[0].id)}</select>
            </label>
            <label class="field">
              <span>To</span>
              <input name="email" type="email" value="${esc(data.email || '')}" placeholder="Customer email" autocomplete="off" required>
            </label>
            <label class="field">
              <span>Amount</span>
              <div class="money-input">
                <span aria-hidden="true">$</span>
                <input name="amount" inputmode="decimal" autocomplete="off" placeholder="0.00" aria-label="Amount" required>
              </div>
            </label>
            <label class="field">
              <span>Note <em style="font-style:normal;color:#8d99ab">(optional)</em></span>
              <input name="note" placeholder="What's it for?" autocomplete="off" maxlength="120">
            </label>
            ${pinField()}
            <button class="btn btn--primary" type="submit">Send money</button>
            <p class="fine">Send to another Futurebank customer by the email on their account. The transfer is pending until it clears.</p>
          </form>`,
      };
    },

    pay: (data) => {
      const cash = activeCash();
      if (!cash.length) {
        return { kicker: 'Bill pay', title: 'Pay a bill', body: noAccountMessage() };
      }
      if (!state.payees.length) {
        return {
          kicker: 'Bill pay',
          title: 'Pay a bill',
          body: '<p class="fine" style="margin:8px 0 0">Add a payee before paying a bill.</p><button class="btn btn--primary btn--wide" style="margin-top:14px" data-sheet="payee-form">Add a payee</button>',
        };
      }
      const selected = Number(data.payeeId || (state.payees[0] || {}).id);
      return {
        kicker: 'Bill pay',
        title: 'Pay a bill',
        body: `
          <form class="form" data-form="pay" novalidate>
            <label class="field">
              <span>From</span>
              <select name="accountId">${accountOptions(cash, cash[0].id)}</select>
            </label>
            <label class="field">
              <span>Payee</span>
              <select name="payeeId">${payeeOptions(selected)}</select>
            </label>
            <label class="field">
              <span>Amount</span>
              <div class="money-input">
                <span aria-hidden="true">$</span>
                <input name="amount" inputmode="decimal" autocomplete="off" placeholder="0.00" aria-label="Amount" required>
              </div>
            </label>
            <label class="field">
              <span>Note <em style="font-style:normal;color:#8d99ab">(optional)</em></span>
              <input name="note" placeholder="Account number or memo" autocomplete="off" maxlength="120">
            </label>
            ${pinField()}
            <button class="btn btn--primary" type="submit">Pay now</button>
            <p class="fine">Bill payments are pending until they clear on your account.</p>
          </form>`,
      };
    },

    deposit: () => {
      const cash = activeCash();
      if (!cash.length) {
        return { kicker: 'Add money', title: 'Mobile deposit', body: noAccountMessage() };
      }
      return {
        kicker: 'Add money',
        title: 'Mobile deposit',
        body: `
          <form class="form" data-form="deposit" novalidate>
            <label class="field">
              <span>Deposit to</span>
              <select name="accountId">${accountOptions(cash, cash[0].id)}</select>
            </label>
            <label class="field">
              <span>Amount</span>
              <div class="money-input">
                <span aria-hidden="true">$</span>
                <input name="amount" inputmode="decimal" autocomplete="off" placeholder="0.00" aria-label="Amount" required>
              </div>
            </label>
            <label class="field">
              <span>Check number <em style="font-style:normal;color:#8d99ab">(optional)</em></span>
              <input name="checkNumber" inputmode="numeric" placeholder="1042" maxlength="20">
            </label>
            ${pinField()}
            <button class="btn btn--primary" type="submit">Submit deposit</button>
            <p class="fine">Deposits are pending until the funds are added to your account.</p>
          </form>`,
      };
    },

    password: () => ({
      kicker: 'Security',
      title: 'Change password',
      body: `
        <form class="form" data-form="password" novalidate>
          ${state.user && state.user.mustChangePassword
            ? '<p class="fine"><strong>You signed in with a temporary password.</strong> Choose a new password before continuing.</p>'
            : ''}
          <label class="field">
            <span>Current password</span>
            <input name="current" type="password" autocomplete="current-password" required>
          </label>
          <label class="field">
            <span>New password</span>
            <input name="next" type="password" autocomplete="new-password" minlength="8" required>
          </label>
          <p class="fine">At least 8 characters, with uppercase, lowercase and a number.</p>
          <label class="field">
            <span>Confirm new password</span>
            <input name="confirm" type="password" autocomplete="new-password" required>
          </label>
          <p class="form-error" role="alert" hidden></p>
          <button class="btn btn--primary" type="submit">Update password</button>
        </form>`,
    }),

    filter: () => {
      const categories = categoriesInUse();
      return {
        kicker: 'Activity',
        title: 'Filter transactions',
        body: `
          <form class="form" data-form="filter" novalidate>
            <label class="field">
              <span>Account</span>
              <select name="accountId">
                <option value="">All accounts</option>
                ${state.accounts.map((a) => `<option value="${a.id}"${String(state.filter.accountId) === String(a.id) ? ' selected' : ''}>${esc(a.name)} ••${esc(a.last4)}</option>`).join('')}
              </select>
            </label>
            <label class="field">
              <span>Category</span>
              <select name="category">
                <option value="">All categories</option>
                ${categories.map((c) => `<option value="${esc(c)}"${state.filter.category === c ? ' selected' : ''}>${esc(c)}</option>`).join('')}
              </select>
            </label>
            <label class="field">
              <span>Search</span>
              <input name="q" value="${esc(state.filter.q)}" placeholder="Description or reference" autocomplete="off">
            </label>
            <button class="btn btn--primary" type="submit">Apply filter</button>
          </form>`,
      };
    },

    'payee-form': (data) => {
      const payee = data.id ? payeeById(data.id) : null;
      return {
        kicker: payee ? 'Edit payee' : 'New payee',
        title: payee ? payee.name : 'Add a payee',
        body: `
          <form class="form" data-form="payee" novalidate>
            <input type="hidden" name="id" value="${payee ? payee.id : ''}">
            <label class="field">
              <span>Payee name</span>
              <input name="name" value="${payee ? esc(payee.name) : ''}" placeholder="City Power &amp; Light" required maxlength="80">
            </label>
            <label class="field">
              <span>Category</span>
              <input name="category" value="${payee ? esc(payee.category) : 'Bills'}" placeholder="Electric, Rent, Phone" maxlength="40">
            </label>
            <label class="field">
              <span>Account reference <em style="font-style:normal;color:#8d99ab">(optional)</em></span>
              <input name="accountRef" value="${payee ? esc(payee.accountRef) : ''}" placeholder="•• 4417" maxlength="40">
            </label>
            <label class="check">
              <input type="checkbox" name="autopay" value="1"${payee && payee.autopay ? ' checked' : ''}>
              <span>Auto-pay reminder</span>
            </label>
            <p class="form-error" role="alert" hidden></p>
            <button class="btn btn--primary" type="submit">${payee ? 'Save payee' : 'Add payee'}</button>
            ${payee ? `<button class="btn btn--ghost" type="button" data-action="delete-payee" data-id="${payee.id}">Remove payee</button>` : ''}
          </form>`,
      };
    },

    'scheduled-form': () => ({
      kicker: 'Scheduled payments',
      title: 'Schedule a payment',
      body: `
        <form class="form" data-form="scheduled" novalidate>
          <label class="field">
            <span>From</span>
            <select name="accountId">${accountOptions(activeCash(), (activeCash()[0] || {}).id)}</select>
          </label>
          <label class="field">
            <span>Payee</span>
            ${state.payees.length
              ? `<select name="payeeId">${payeeOptions((state.payees[0] || {}).id)}</select>`
              : '<input name="payeeName" placeholder="Payee name" required maxlength="80">'}
          </label>
          <label class="field">
            <span>Amount</span>
            <div class="money-input">
              <span aria-hidden="true">$</span>
              <input name="amount" inputmode="decimal" autocomplete="off" placeholder="0.00" aria-label="Amount" required>
            </div>
          </label>
          <label class="field">
            <span>First payment</span>
            <input name="date" type="date" value="${inDays(7)}" required>
          </label>
          <label class="field">
            <span>Repeat</span>
            <select name="cadence">
              <option value="once">One time</option>
              <option value="monthly">Every month</option>
            </select>
          </label>
          <p class="form-error" role="alert" hidden></p>
          ${pinField()}
          <button class="btn btn--primary" type="submit">Schedule payment</button>
          <p class="fine">Due payments are processed automatically when your account has enough money.</p>
        </form>`,
    }),

    profile: () => ({
      kicker: 'Personal details',
      title: 'Your profile',
      body: `
        <div class="avatar-edit">
          <span class="avatar avatar--lg" id="avatarPreview">${avatarContent(state.user.name)}</span>
          <div class="avatar-edit__main">
            <div class="avatar-edit__actions">
              <button class="btn btn--ghost" type="button" data-action="pick-avatar">Upload photo</button>
              ${state.user.hasAvatar ? '<button class="link" type="button" data-action="remove-avatar">Remove photo</button>' : ''}
            </div>
            <p class="fine">JPEG, PNG or WebP, up to 2 MB. The photo is resized before it is saved.</p>
          </div>
          <input type="file" id="avatarInput" accept="image/jpeg,image/png,image/webp" hidden>
        </div>
        ${state.accounts.length ? `
          <div class="profile-block">
            <h3 class="profile-block__title">Account numbers</h3>
            <ul class="rows">
              ${state.accounts.map((a) => `
                <li>
                  <span class="row row--static">
                    <span class="row__main">
                      <span class="row__name" data-i18n-skip>${esc(a.name)}</span>
                      <span class="row__meta">${esc(accountNumberLabel(a.accountNumber))}</span>
                    </span>
                    <button class="pill" type="button" data-action="copy-account" data-number="${esc(a.accountNumber)}">Copy</button>
                  </span>
                </li>`).join('')}
            </ul>
          </div>` : ''}
        <form class="form" data-form="profile" novalidate>
          <label class="field">
            <span>Name</span>
            <input name="name" value="${esc(state.user.name)}" required maxlength="80">
          </label>
          <label class="field">
            <span>Email</span>
            <input value="${esc(state.user.email)}" disabled>
          </label>
          <p class="fine">Contact support to change the email on your account.</p>
          <label class="field">
            <span>Phone</span>
            <input name="phone" value="${esc(state.user.phone)}" maxlength="40">
          </label>
          <label class="field">
            <span>Street address</span>
            <input name="addressLine" value="${esc(state.user.addressLine)}" maxlength="120">
          </label>
          <div class="field-row">
            <label class="field">
              <span>City</span>
              <input name="city" value="${esc(state.user.city)}" maxlength="60">
            </label>
            <label class="field">
              <span>State</span>
              <input name="state" value="${esc(state.user.state)}" maxlength="40">
            </label>
          </div>
          <label class="field">
            <span>ZIP</span>
            <input name="zip" value="${esc(state.user.zip)}" inputmode="numeric" maxlength="12">
          </label>
          <p class="form-error" role="alert" hidden></p>
          <button class="btn btn--primary" type="submit">Save details</button>
        </form>`,
    }),

    statements: () => ({
      kicker: 'Documents',
      title: 'Statements',
      body: state.accounts.length ? `
        <p class="fine">Download a CSV of every completed transaction on an account. Your browser saves it as a file.</p>
        <ul class="rows" style="margin-top:12px">
          ${state.accounts.map((a) => `
            <li>
              <div class="row row--static">
                <span class="row__ic"><svg class="icon"><use href="#i-doc"/></svg></span>
                <span class="row__main">
                  <span class="row__name" data-i18n-skip>${esc(a.name)} · ${esc(accountNumberLabel(a.accountNumber))}</span>
                  <span class="row__meta">${i18nCount('transactions', state.transactions.filter((t) => t.accountId === a.id).length, `${state.transactions.filter((t) => t.accountId === a.id).length} transactions`)}</span>
                </span>
                <a class="pill" href="/api/customer/statements.csv?accountId=${a.id}" download>Download</a>
              </div>
            </li>`).join('')}
        </ul>
      ` : '<p class="empty">No accounts to export yet.</p>',
    }),

    linked: () => ({
      kicker: 'External accounts',
      title: 'Linked accounts',
      body: `
        ${state.externalAccounts.length ? `
          <ul class="rows">
            ${state.externalAccounts.map((e) => `
              <li>
                <div class="row row--static">
                  <span class="row__ic row__ic--soft">${esc(initials(e.bankName))}</span>
                  <span class="row__main">
                    <span class="row__name" data-i18n-skip>${esc(e.bankName)} ••${esc(e.accountLast4)}</span>
                    <span class="row__meta">${e.nickname ? `<span data-i18n-skip>${esc(e.nickname)}</span>` : 'Linked account'}</span>
                  </span>
                  <button class="link" data-action="delete-external" data-id="${e.id}">Remove</button>
                </div>
              </li>`).join('')}
          </ul>
          <form class="form" data-form="external-transfer" novalidate style="margin-top:16px">
            <p class="fine">Send money to a linked account.</p>
            <label class="field">
              <span>From</span>
              <select name="accountId">${accountOptions(activeCash(), (activeCash()[0] || {}).id)}</select>
            </label>
            <label class="field">
              <span>To</span>
              <select name="externalId">
                ${state.externalAccounts.map((e) => `<option value="${e.id}">${esc(e.bankName)} ••${esc(e.accountLast4)}</option>`).join('')}
              </select>
            </label>
            <label class="field">
              <span>Amount</span>
              <div class="money-input">
                <span aria-hidden="true">$</span>
                <input name="amount" inputmode="decimal" autocomplete="off" placeholder="0.00" aria-label="Amount" required>
              </div>
            </label>
            ${pinField()}
            <button class="btn btn--primary" type="submit">Send to linked account</button>
          </form>
        ` : '<p class="empty">No linked accounts yet.</p>'}
        <form class="form" data-form="external" novalidate style="margin-top:18px">
          <p class="fine">Link another bank account for transfers.</p>
          <label class="field">
            <span>Bank name</span>
            <input name="bankName" placeholder="Harbor Credit Union" required maxlength="80">
          </label>
          <label class="field">
            <span>Nickname <em style="font-style:normal;color:#8d99ab">(optional)</em></span>
            <input name="nickname" placeholder="Harbor savings" maxlength="60">
          </label>
          <label class="field">
            <span>Last four digits</span>
            <input name="accountLast4" inputmode="numeric" placeholder="8842" maxlength="4" required>
          </label>
          <p class="form-error" role="alert" hidden></p>
          <button class="btn btn--primary" type="submit">Link account</button>
        </form>`,
    }),

    deposits: () => ({
      kicker: 'Mobile deposits',
      title: 'Deposits',
      body: `
        <button class="btn btn--primary btn--wide" style="margin:0 0 14px" data-sheet="deposit">New deposit</button>
        ${state.deposits.length ? `
          <ul class="rows">
            ${state.deposits.map((d) => `
              <li>
                <div class="row row--static">
                  <span class="row__ic"><svg class="icon"><use href="#i-camera"/></svg></span>
                  <span class="row__main">
                    <span class="row__name">${usd(d.amountCents)} · ${esc((accountById(d.accountId) || {}).name || d.accountName || 'Account')}</span>
                    <span class="row__meta">${esc(d.checkNumber ? `Check ••${d.checkNumber} · ` : '')}${esc(whenLabel(d.createdAt))} · ${esc(depositStatusLabel(d.status))}</span>
                  </span>
                  <span class="badge">${esc(depositStatusLabel(d.status))}</span>
                </div>
              </li>`).join('')}
          </ul>` : '<p class="empty">No deposits submitted.</p>'}`,
    }),

    'budget-form': () => ({
      kicker: 'Plan',
      title: 'Monthly budgets',
      body: `
        <form class="form" data-form="budget" novalidate>
          <label class="field">
            <span>Category</span>
            <input name="category" list="budgetCategories" placeholder="Groceries" required maxlength="40">
            <datalist id="budgetCategories">
              ${categoriesInUse().map((c) => `<option value="${esc(c)}"></option>`).join('')}
            </datalist>
          </label>
          <label class="field">
            <span>Monthly limit</span>
            <div class="money-input">
              <span aria-hidden="true">$</span>
              <input name="amount" inputmode="decimal" autocomplete="off" placeholder="0.00" aria-label="Monthly limit" required>
            </div>
          </label>
          <p class="form-error" role="alert" hidden></p>
          <button class="btn btn--primary" type="submit">Save budget</button>
        </form>
        <div style="margin-top:16px">
          ${state.budgets.length ? state.budgets.map((b) => `
            <div class="row row--static">
              <span class="row__main">
                <span class="row__name" data-i18n-skip>${esc(b.category)}</span>
                <span class="row__meta">${usd(b.limitCents)} per month</span>
              </span>
              <button class="link" data-action="delete-budget" data-category="${esc(b.category)}">Remove</button>
            </div>`).join('') : '<p class="empty">No category budgets yet.</p>'}
        </div>`,
    }),

    'goal-form': () => ({
      kicker: 'Savings',
      title: 'Savings goal',
      body: `
        <form class="form" data-form="goal" novalidate>
          <label class="field">
            <span>Target balance in savings</span>
            <div class="money-input">
              <span aria-hidden="true">$</span>
              <input name="amount" inputmode="decimal" autocomplete="off" value="${centsToInput(state.user.savingsGoalCents)}" aria-label="Savings goal" required>
            </div>
          </label>
          <p class="fine">This target is stored on your profile and tracks the money in your savings accounts.</p>
          <p class="form-error" role="alert" hidden></p>
          <button class="btn btn--primary" type="submit">Save goal</button>
        </form>`,
    }),

    redeem: () => ({
      kicker: 'Futurebank Rewards',
      title: 'Redeem points',
      body: `
        <form class="form" data-form="redeem" novalidate>
          <p class="fine">${i18nNumber(state.user.rewardPoints || 0)} points available. 80 points becomes $1.00 in cash back.</p>
          <label class="field">
            <span>Points to redeem</span>
            <input name="points" inputmode="numeric" placeholder="500" required>
          </label>
          <label class="field">
            <span>Deposit to</span>
            <select name="accountId">${accountOptions(activeCash(), (activeCash()[0] || {}).id)}</select>
          </label>
          <p class="form-error" role="alert" hidden></p>
          ${pinField()}
          <button class="btn btn--primary" type="submit">Redeem</button>
        </form>`,
    }),

    pin: () => ({
      kicker: 'Security',
      title: state.user && state.user.pinSet ? 'Change transaction PIN' : 'Create a transaction PIN',
      body: `
        <form class="form" data-form="pin" novalidate>
          <label class="field">
            <span>${state.user && state.user.pinSet ? 'New 4-digit PIN' : 'Choose a 4-digit PIN'}</span>
            <input name="pin" inputmode="numeric" autocomplete="off" maxlength="4" minlength="4"
              pattern="[0-9]{4}" placeholder="4 digits" required aria-label="Transaction PIN">
          </label>
          <label class="field">
            <span>Sign-in password</span>
            <input name="password" type="password" autocomplete="current-password" required
              placeholder="Confirm it is you">
          </label>
          <p class="fine">The PIN is stored hashed. After five incorrect attempts the PIN locks for 15 minutes; you can reset it here with your password.</p>
          <p class="form-error" role="alert" hidden></p>
          <button class="btn btn--primary" type="submit">${state.user && state.user.pinSet ? 'Save PIN' : 'Create PIN'}</button>
        </form>`,
    }),

    security: () => ({
      kicker: 'Security',
      title: 'Sign-in activity',
      body: `
        <h3 style="font-size:15px;margin:0 0 8px">Active sessions</h3>
        ${state.sessions.length ? `
          <ul class="rows">
            ${state.sessions.map((s) => `
              <li>
                <div class="row row--static">
                  <span class="row__ic"><svg class="icon"><use href="#i-shield"/></svg></span>
                  <span class="row__main">
                    <span class="row__name">${s.current ? 'This device' : 'Signed-in device'}</span>
                    <span class="row__meta">Started ${esc(whenLabel(s.createdAt))} · expires ${esc(dateOnly(s.expiresAt))}</span>
                  </span>
                  ${s.current ? '<span class="badge">Current</span>' : `<button class="link" data-action="revoke-session" data-id="${esc(s.id)}">Sign out</button>`}
                </div>
              </li>`).join('')}
          </ul>` : '<p class="empty">No active sessions.</p>'}
        <h3 style="font-size:15px;margin:18px 0 8px">Recent sign-ins</h3>
        ${state.loginEvents.length ? `
          <ul class="rows">
            ${state.loginEvents.map((e) => `
              <li>
                <div class="row row--static">
                  <span class="row__main">
                    <span class="row__name">${esc(e.ip || 'This device')}</span>
                    <span class="row__meta">${esc(whenLabel(e.occurredAt))}</span>
                  </span>
                </div>
              </li>`).join('')}
          </ul>` : '<p class="empty">No sign-ins recorded.</p>'}`,
    }),
  };

  // ------------------------------------------------------------ live support

  const SUPPORT_CATS = ['transfers', 'cards', 'account', 'bills', 'fraud', 'other'];
  const SUPPORT_CAT_UI = {
    transfers: {
      labelKey: 'supportTopicTransfers', label: 'Transfers',
      tabKey: 'supportTabTransfers', tab: 'Transfers',
      icon: 'i-swap', tint: 'tint-blue',
      introKey: 'supportIntroTransfers',
      intro: "Hi {name} — you're through to Futurebank Care. I can help with a transfer that's pending, missing or failed. What's happening with your transfer?",
    },
    cards: {
      labelKey: 'supportTopicCards', label: 'Cards & payments',
      tabKey: 'supportTabCards', tab: 'Cards',
      icon: 'i-card', tint: 'tint-teal',
      introKey: 'supportIntroCards',
      intro: "Hi {name} — you're through to Futurebank Care. I can help with cards, payments, limits or a declined transaction. What's going on?",
    },
    account: {
      labelKey: 'supportTopicAccount', label: 'Account & deposits',
      tabKey: 'supportTabAccount', tab: 'Account',
      icon: 'i-wallet', tint: 'tint-indigo',
      introKey: 'supportIntroAccount',
      intro: "Hi {name} — you're through to Futurebank Care. I can help with your profile, password or PIN, statements and deposits. What do you need a hand with?",
    },
    bills: {
      labelKey: 'supportTopicBills', label: 'Bills & loans',
      tabKey: 'supportTabBills', tab: 'Bills',
      icon: 'i-receipt', tint: 'tint-amber',
      introKey: 'supportIntroBills',
      intro: "Hi {name} — you're through to Futurebank Care. I can help with bills, scheduled payments and loan repayments. What would you like to check?",
    },
    fraud: {
      labelKey: 'supportTopicFraud', label: 'Report fraud',
      tabKey: 'supportTabFraud', tab: 'Fraud',
      icon: 'i-shield', tint: 'tint-rose',
      introKey: 'supportIntroFraud',
      intro: "Hi {name} — you're through to Futurebank Care. If you think money or your card is at risk, freeze your card in Cards → Freeze card straight away. Tell me what you've noticed and I'll help you secure everything.",
    },
    other: {
      labelKey: 'supportTopicOther', label: 'General',
      tabKey: 'supportTabOther', tab: 'Other',
      icon: 'i-chat', tint: 'tint-slate',
      introKey: 'supportIntroOther',
      intro: "Hi {name} — you're through to Futurebank Care. Tell me what you need a hand with and I'll do my best to help.",
    },
  };

  const supportUi = {
    open: false,
    screen: 'center',
    sheetOpen: false,
    draftCategory: 'transfers',
    activeTicketId: null,
    faqTab: 'popular',
    faqOpenId: null,
    pending: null,
    sending: false,
    lastFocus: null,
    recentSig: '',
    faqSig: '',
    chatSig: '',
  };

  let supportTimer = 0;
  let supportPolling = false;
  let supportLastPoll = 0;
  let supportTypingPingAt = 0;
  const supportReadInFlight = new Set();

  const currentLang = () => (window.FBi18n && FBi18n.getLanguage ? FBi18n.getLanguage() : 'en');

  function supportCategoryKey(value) {
    return SUPPORT_CATS.includes(value) ? value : 'other';
  }

  function supportCatUi(value) {
    return SUPPORT_CAT_UI[supportCategoryKey(value)];
  }

  function supportFirstName() {
    const raw = state.user && state.user.name ? String(state.user.name).trim() : '';
    return raw ? raw.split(/\s+/)[0] : 'there';
  }

  function activeSupportTicket() {
    if (supportUi.activeTicketId == null) return null;
    return state.support.find((t) => String(t.id) === String(supportUi.activeTicketId)) || null;
  }

  function supportTabLabel(key) {
    if (key === 'popular') return i18nText('supportTabPopular', {}, 'Popular');
    const ui = SUPPORT_CAT_UI[key] || SUPPORT_CAT_UI.other;
    return i18nText(ui.tabKey, {}, ui.tab);
  }

  function supportChatTime(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const locale = document.documentElement.lang || 'en';
    return date.toLocaleTimeString(locale === 'en' ? 'en-US' : locale, { hour: 'numeric', minute: '2-digit' });
  }

  function supportShortWhen(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const now = new Date();
    const locale = document.documentElement.lang || 'en';
    if (date.toDateString() === now.toDateString()) return supportChatTime(iso);
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (date.toDateString() === yesterday.toDateString()) return i18nText('yesterday', {}, 'Yesterday');
    return date.toLocaleDateString(locale === 'en' ? 'en-US' : locale, { month: 'short', day: 'numeric' });
  }

  function faqText(faq) {
    const lang = currentLang();
    const translations = (faq && faq.translations) || {};
    const entry = translations[lang] || translations.en || {};
    return { q: String(entry.q || ''), a: String(entry.a || '') };
  }

  function renderSupportBadge() {
    const count = Number(state.supportUnread || 0);
    const text = count > 9 ? '9+' : String(count);
    const fab = document.getElementById('chatFab');
    if (fab) {
      fab.classList.toggle('has-unread', count > 0);
      let badge = fab.querySelector('.chat-fab__badge');
      if (count > 0) {
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'chat-fab__badge';
          fab.appendChild(badge);
        }
        badge.textContent = text;
      } else if (badge) {
        badge.remove();
      }
    }
    if (supportTileBadgeEl) {
      supportTileBadgeEl.hidden = count <= 0;
      supportTileBadgeEl.textContent = count > 0 ? text : '';
    }
  }

  function renderSupportStatus() {
    if (!supportOverlay) return;
    const online = Boolean(state.supportOnline);
    const name = supportFirstName();
    supportOverlay.classList.toggle('is-away', !online);
    if (supportGreetingEl) {
      supportGreetingEl.textContent = i18nText('supportGreeting', { name }, `Hi ${name}`);
    }
    if (supportHeroStatusEl) {
      supportHeroStatusEl.textContent = online
        ? i18nText('supportStatusOnline', {}, 'Online now · replies in under a minute')
        : i18nText('supportStatusAway', {}, "Away right now · leave a message and we'll reply here");
    }
    if (supportPillStatusEl) {
      supportPillStatusEl.textContent = online
        ? i18nText('supportPillOnline', {}, 'Online')
        : i18nText('supportPillAway', {}, 'Away');
    }
    if (supportChatStatusEl) {
      supportChatStatusEl.textContent = online
        ? i18nText('supportStatusOnline', {}, 'Online now · replies in under a minute')
        : i18nText('supportChatAway', {}, "Away · we'll reply here when we're back");
    }
    if (supportSheetStatusEl) {
      supportSheetStatusEl.textContent = online
        ? i18nText('supportSheetOnline', {}, 'Futurebank Care is online now — average reply under a minute.')
        : i18nText('supportSheetAway', {}, "Futurebank Care is away right now — leave a message and we'll reply here.");
    }
  }

  function supportLastBody(ticket) {
    const messages = ticket.messages || [];
    if (messages.length) return messages[messages.length - 1].body || '';
    return ticket.reply || ticket.body || '';
  }

  function renderSupportRecent(force = false) {
    if (!supportRecentListEl) return;
    const tickets = state.support
      .slice()
      .sort((a, b) => (a.status === 'closed' ? 1 : 0) - (b.status === 'closed' ? 1 : 0))
      .slice(0, 4);
    const signature = `${currentLang()}|${JSON.stringify(tickets.map((t) => [
      t.id, t.subject, t.category, t.status, Number(t.unread || 0), supportLastBody(t),
    ]))}`;
    if (!force && signature === supportUi.recentSig) return;
    supportUi.recentSig = signature;
    if (!tickets.length) {
      const empty = i18nText('supportNoRecent', {}, "No conversations yet. Start a chat and we'll pick it up here.");
      supportRecentListEl.innerHTML = `<p class="conv-empty" data-i18n-skip>${esc(empty)}</p>`;
      return;
    }
    supportRecentListEl.innerHTML = tickets.map((ticket) => {
      const ui = supportCatUi(ticket.category);
      const unread = Number(ticket.unread || 0);
      return `
        <button class="conv-row" type="button" data-support-ticket="${ticket.id}">
          <span class="conv-ic ${ui.tint}"><svg class="icon"><use href="#${ui.icon}"/></svg></span>
          <span class="conv-main">
            <span class="conv-top">
              <strong data-i18n-skip>${esc(ticket.subject)}</strong>
              ${unread > 0 ? `<span class="unread">${unread > 9 ? '9+' : unread}</span>` : ''}
            </span>
            <span class="conv-sub" data-i18n-skip>${esc(supportLastBody(ticket))}</span>
          </span>
          <span class="conv-time" data-i18n-skip>${esc(supportShortWhen(ticket.createdAt))}</span>
        </button>`;
    }).join('');
  }

  function renderSupportFaqs(force = false) {
    if (!supportFaqTabsEl || !supportFaqListEl) return;
    const faqs = Array.isArray(state.faqs) ? state.faqs.filter((faq) => faq && faq.enabled !== false) : [];
    const available = ['popular', ...SUPPORT_CATS].filter((key) => (
      key === 'popular' ? faqs.some((faq) => faq.popular) : faqs.some((faq) => faq.category === key)
    ));
    const tabs = available.length ? available : ['popular'];
    if (!tabs.includes(supportUi.faqTab)) supportUi.faqTab = tabs[0];
    const signature = `${currentLang()}|${supportUi.faqTab}|${supportUi.faqOpenId || ''}|${JSON.stringify(faqs)}`;
    if (!force && signature === supportUi.faqSig) return;
    supportUi.faqSig = signature;

    supportFaqTabsEl.innerHTML = tabs.map((key) => {
      const active = key === supportUi.faqTab;
      return `<button class="help-tab${active ? ' is-active' : ''}" type="button" role="tab" data-support-faq-tab="${key}" aria-selected="${active}" data-i18n-skip>${esc(supportTabLabel(key))}</button>`;
    }).join('');

    const items = supportUi.faqTab === 'popular'
      ? faqs.filter((faq) => faq.popular)
      : faqs.filter((faq) => faq.category === supportUi.faqTab);
    if (!items.length) {
      const empty = i18nText('supportNoFaqs', {}, "No answers here yet. Start a live chat and we'll help.");
      supportFaqListEl.innerHTML = `<li class="faq-empty" data-i18n-skip>${esc(empty)}</li>`;
      return;
    }
    supportFaqListEl.innerHTML = items.map((faq, index) => {
      const text = faqText(faq);
      const open = Number(supportUi.faqOpenId) === Number(faq.id);
      const pop = faq.popular && supportUi.faqTab !== 'popular'
        ? ` <span class="pop-tag" data-i18n-skip>${esc(i18nText('supportPopularTag', {}, 'Popular'))}</span>`
        : '';
      return `
        <li class="faq-item${open ? ' is-open' : ''}">
          <button class="faq-q" type="button" data-support-faq="${faq.id}" aria-expanded="${open}">
            <span class="faq-num">${String(index + 1).padStart(2, '0')}</span>
            <span class="faq-q-text"><span data-i18n-skip>${esc(text.q)}</span>${pop}</span>
            <svg class="icon faq-chev" aria-hidden="true"><use href="#i-chevron"/></svg>
          </button>
          <div class="faq-a" data-i18n-skip>${esc(text.a)}</div>
        </li>`;
    }).join('');
  }

  function supportMessageHtml(message) {
    const isSupport = message.author === 'support';
    const time = supportChatTime(message.createdAt);
    const bubble = `<div class="bubble" data-i18n-skip>${esc(message.body)}</div>`;
    if (isSupport) {
      return `
        <div class="msg msg--agent">
          <span class="msg-avatar" aria-hidden="true"><svg viewBox="0 0 120 112"><use href="#mascot"/></svg></span>
          <div class="msg-col">
            ${bubble}
            <span class="msg-meta" data-i18n-skip>${esc(time)}</span>
          </div>
        </div>`;
    }
    const read = Boolean(message.readAt);
    const stateLabel = read
      ? i18nText('supportRead', {}, 'Read')
      : i18nText('supportDelivered', {}, 'Delivered');
    return `
      <div class="msg msg--user">
        <div class="msg-col">
          ${bubble}
          <span class="msg-meta" data-i18n-skip>${esc(time)} · ${esc(stateLabel)}${read ? ' <svg class="icon" aria-hidden="true"><use href="#i-check-double"/></svg>' : ''}</span>
        </div>
      </div>`;
  }

  function renderSupportChat(force = false, forceBottom = false) {
    if (!supportChatMessagesEl) return;
    let ticket = activeSupportTicket();
    if (!ticket && supportUi.activeTicketId != null) supportUi.activeTicketId = null;
    ticket = activeSupportTicket();
    const categoryKey = ticket ? supportCategoryKey(ticket.category) : supportCategoryKey(supportUi.draftCategory);
    const ui = SUPPORT_CAT_UI[categoryKey];
    const name = supportFirstName();
    if (supportIntroTextEl) {
      supportIntroTextEl.textContent = i18nText(ui.introKey, { name }, ui.intro.replace('{name}', name));
    }
    if (supportChatCategoryEl) {
      supportChatCategoryEl.textContent = i18nText(ui.labelKey, {}, ui.label);
    }
    const messages = ticket && Array.isArray(ticket.messages) ? ticket.messages : [];
    const typing = Boolean(ticket && ticket.typing && ticket.typing.support && !supportUi.pending);
    const pending = supportUi.pending;
    const signature = JSON.stringify([
      currentLang(),
      ticket ? ticket.id : 'draft',
      categoryKey,
      messages.map((m) => [m.author, m.body, m.createdAt, m.readAt || '']),
      typing,
      pending ? [pending.body, pending.createdAt] : null,
    ]);
    if (!force && signature === supportUi.chatSig) return;
    supportUi.chatSig = signature;

    const nearBottom = supportChatBodyEl
      ? supportChatBodyEl.scrollHeight - supportChatBodyEl.scrollTop - supportChatBodyEl.clientHeight < 140
      : false;
    const parts = messages.map(supportMessageHtml);
    if (pending) {
      parts.push(`
        <div class="msg msg--user msg--pending">
          <div class="msg-col">
            <div class="bubble" data-i18n-skip>${esc(pending.body)}</div>
            <span class="msg-meta" data-i18n-skip>${esc(supportChatTime(pending.createdAt))} · ${esc(i18nText('supportSending', {}, 'Sending…'))}</span>
          </div>
        </div>`);
    }
    supportChatMessagesEl.innerHTML = parts.join('');
    if (supportTypingEl) supportTypingEl.hidden = !typing;
    if (supportSuggestEl) supportSuggestEl.hidden = Boolean(ticket) || Boolean(pending);
    if ((forceBottom || nearBottom) && supportChatBodyEl) {
      window.requestAnimationFrame(() => {
        supportChatBodyEl.scrollTop = supportChatBodyEl.scrollHeight;
      });
    }
  }

  function showSupportError(message) {
    if (!supportChatErrorEl) return;
    supportChatErrorEl.textContent = message || '';
    supportChatErrorEl.hidden = !message;
  }

  function hideSupportError() {
    if (!supportChatErrorEl) return;
    supportChatErrorEl.hidden = true;
    supportChatErrorEl.textContent = '';
  }

  function upsertSupportTicket(ticket) {
    if (!ticket) return;
    const copy = { ...ticket, unread: Number(ticket.unread || 0) };
    const index = state.support.findIndex((item) => String(item.id) === String(copy.id));
    if (index >= 0) state.support.splice(index, 1, copy);
    else state.support.unshift(copy);
    state.supportUnread = state.support.reduce((total, item) => total + Number(item.unread || 0), 0);
    renderSupportBadge();
  }

  function supportSubject(body) {
    const clean = String(body || '').replace(/\s+/g, ' ').trim();
    if (!clean) return 'Support request';
    if (clean.length <= 80) return clean;
    return `${clean.slice(0, 79).trimEnd()}…`;
  }

  async function markTicketRead(ticket) {
    if (!ticket || !Number(ticket.unread || 0)) return;
    if (supportReadInFlight.has(ticket.id)) return;
    supportReadInFlight.add(ticket.id);
    const seen = (ticket.messages || []).filter((m) => m.author === 'support');
    const through = seen.length ? seen[seen.length - 1].createdAt : (ticket.repliedAt || '');
    try {
      await api(`/api/customer/support/${ticket.id}/read`, {
        method: 'POST',
        body: through ? { through } : {},
      });
      const current = state.support.find((item) => String(item.id) === String(ticket.id));
      if (current) current.unread = 0;
      state.supportUnread = state.support.reduce((total, item) => total + Number(item.unread || 0), 0);
      renderSupportBadge();
      renderSupportRecent(true);
    } catch (err) {
      // The next poll or open retries.
    } finally {
      supportReadInFlight.delete(ticket.id);
    }
  }

  function maybeMarkActiveSupportRead() {
    if (!supportUi.open || supportUi.screen !== 'chat') return;
    const ticket = activeSupportTicket();
    if (ticket && Number(ticket.unread || 0) > 0) markTicketRead(ticket);
  }

  async function sendSupportMessage(raw) {
    const body = String(raw || '').trim();
    if (!body || supportUi.sending) return;
    const input = supportChatInputEl;
    hideSupportError();
    supportUi.sending = true;
    if (supportSendBtnEl) supportSendBtnEl.disabled = true;
    supportUi.pending = { body, createdAt: new Date().toISOString() };
    renderSupportChat(true, true);
    try {
      let ticket = null;
      if (supportUi.activeTicketId != null) {
        const existing = activeSupportTicket();
        if (!existing) throw new Error(i18nText('supportTicketGone', {}, 'That conversation is no longer available. Start a new chat.'));
        const seen = (existing.messages || []).filter((m) => m.author === 'support');
        const through = seen.length ? seen[seen.length - 1].createdAt : (existing.repliedAt || '');
        const result = await api(`/api/customer/support/${existing.id}/messages`, {
          method: 'POST',
          body: through ? { body, through } : { body },
        });
        ticket = result.ticket;
      } else {
        const result = await api('/api/customer/support', {
          method: 'POST',
          body: { subject: supportSubject(body), body, category: supportCategoryKey(supportUi.draftCategory) },
        });
        ticket = result.ticket;
        if (ticket) supportUi.activeTicketId = ticket.id;
      }
      supportUi.pending = null;
      supportUi.sending = false;
      if (ticket) upsertSupportTicket({ ...ticket, unread: 0 });
      if (input) input.value = '';
      renderSupportChat(true, true);
      renderSupportRecent(true);
      renderSupportBadge();
      if (input) input.focus({ preventScroll: true });
    } catch (err) {
      supportUi.pending = null;
      supportUi.sending = false;
      if (input && !input.value.trim()) input.value = body;
      showSupportError(err && err.message ? err.message : i18nText('supportSendFailed', {}, 'Message could not be sent. Try again.'));
      renderSupportChat(true, true);
      if (input) input.focus({ preventScroll: true });
    } finally {
      if (supportSendBtnEl) supportSendBtnEl.disabled = false;
    }
  }

  function closeSupportCategorySheet() {
    if (!supportUi.sheetOpen && !supportCatSheetEl?.classList.contains('is-open')) return;
    supportUi.sheetOpen = false;
    if (supportCatSheetEl) {
      supportCatSheetEl.classList.remove('is-open');
      supportCatSheetEl.setAttribute('aria-hidden', 'true');
    }
    if (supportCatScrimEl) supportCatScrimEl.classList.remove('is-open');
  }

  function openSupportCategorySheet() {
    if (!supportUi.open) return;
    supportUi.sheetOpen = true;
    if (supportCatSheetEl) {
      supportCatSheetEl.classList.add('is-open');
      supportCatSheetEl.setAttribute('aria-hidden', 'false');
    }
    if (supportCatScrimEl) supportCatScrimEl.classList.add('is-open');
    if (supportCatCloseEl) supportCatCloseEl.focus({ preventScroll: true });
  }

  function scrollSupportToFaq() {
    const card = document.getElementById('supportHelpCard');
    if (!card || !supportScrollEl) return;
    const top = card.getBoundingClientRect().top - supportScrollEl.getBoundingClientRect().top
      + supportScrollEl.scrollTop - 10;
    supportScrollEl.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  }

  function showSupportScreen(name, options = {}) {
    const next = name === 'chat' ? 'chat' : 'center';
    supportUi.screen = next;
    if (supportCenterScreen) {
      const active = next === 'center';
      supportCenterScreen.classList.toggle('is-active', active);
      supportCenterScreen.setAttribute('aria-hidden', String(!active));
    }
    if (supportChatScreen) {
      const active = next === 'chat';
      supportChatScreen.classList.toggle('is-active', active);
      supportChatScreen.setAttribute('aria-hidden', String(!active));
    }
    closeSupportCategorySheet();
    if (next === 'center') {
      if (supportScrollEl) supportScrollEl.scrollTop = 0;
      if (options.focus !== false && supportCenterScreen) {
        const btn = supportCenterScreen.querySelector('[data-support-close]');
        if (btn) btn.focus({ preventScroll: true });
      }
    } else {
      renderSupportChat(true, true);
      if (options.focus !== false && supportChatInputEl) {
        supportChatInputEl.focus({ preventScroll: true });
      }
      maybeMarkActiveSupportRead();
    }
  }

  function startNewSupportConversation(category) {
    supportUi.draftCategory = supportCategoryKey(category);
    supportUi.activeTicketId = null;
    supportUi.pending = null;
    supportUi.chatSig = '';
    hideSupportError();
    if (supportChatInputEl) supportChatInputEl.value = '';
    closeSupportCategorySheet();
    showSupportScreen('chat');
    renderSupportChat(true, true);
  }

  function openSupportTicket(id) {
    const ticket = state.support.find((item) => String(item.id) === String(id));
    if (!ticket) return;
    supportUi.activeTicketId = ticket.id;
    supportUi.draftCategory = supportCategoryKey(ticket.category);
    supportUi.pending = null;
    supportUi.chatSig = '';
    hideSupportError();
    closeSupportCategorySheet();
    showSupportScreen('chat');
    renderSupportChat(true, true);
    maybeMarkActiveSupportRead();
  }

  function openSupport(view = 'center') {
    if (!supportOverlay) return;
    if (!supportUi.open) {
      supportUi.lastFocus = document.activeElement;
      supportUi.open = true;
      supportOverlay.hidden = false;
      body.classList.add('support-open');
    }
    renderSupportStatus();
    renderSupportRecent(true);
    renderSupportFaqs(true);
    if (view === 'live' || view === 'chat') {
      let ticket = activeSupportTicket();
      if (ticket && ticket.status === 'closed') {
        supportUi.activeTicketId = null;
        supportUi.pending = null;
        ticket = null;
      }
      if (!ticket && supportUi.activeTicketId == null) {
        const latest = state.support
          .slice()
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
          .find((item) => item.status !== 'closed');
        if (latest) {
          supportUi.activeTicketId = latest.id;
          supportUi.draftCategory = supportCategoryKey(latest.category);
        }
      }
      renderSupportChat(true, true);
      showSupportScreen('chat');
    } else if (view === 'faqs') {
      showSupportScreen('center');
      window.requestAnimationFrame(() => window.requestAnimationFrame(scrollSupportToFaq));
    } else if (view === 'contact') {
      showSupportScreen('center');
      window.requestAnimationFrame(() => openSupportCategorySheet());
    } else {
      showSupportScreen('center');
    }
    pollSupport(true);
  }

  function closeSupport(options = {}) {
    if (!supportUi.open) return;
    closeSupportCategorySheet();
    supportUi.open = false;
    if (supportOverlay) supportOverlay.hidden = true;
    body.classList.remove('support-open');
    const focusTarget = supportUi.lastFocus;
    supportUi.lastFocus = null;
    if (options.restoreFocus !== false && focusTarget && typeof focusTarget.focus === 'function') {
      focusTarget.focus({ preventScroll: true });
    }
  }

  async function pollSupport(force = false) {
    if (supportPolling) return;
    const open = supportUi.open;
    if (!force) {
      const interval = open ? 3000 : 10000;
      if (Date.now() - supportLastPoll < interval) return;
    }
    supportPolling = true;
    supportLastPoll = Date.now();
    try {
      const data = await api('/api/customer/support');
      state.support = data.tickets || [];
      state.supportOnline = Boolean(data.online);
      state.supportUnread = Number(data.unread || 0);
      if (Array.isArray(data.faqs)) state.faqs = data.faqs;
      renderSupportBadge();
      if (supportUi.open) {
        renderSupportStatus();
        renderSupportRecent(false);
        renderSupportFaqs(false);
        renderSupportChat(false, false);
        maybeMarkActiveSupportRead();
      }
    } catch (err) {
      // Keep the last good conversation; the next poll retries.
    } finally {
      supportPolling = false;
    }
  }

  function startSupportPoll() {
    if (supportTimer) return;
    supportTimer = window.setInterval(() => pollSupport(false), 3000);
  }

  function stopSupportPoll() {
    if (supportTimer) window.clearInterval(supportTimer);
    supportTimer = 0;
  }

  function renderSupportLanguage() {
    renderSupportStatus();
    renderSupportBadge();
    if (!supportUi.open) {
      supportUi.recentSig = '';
      supportUi.faqSig = '';
      supportUi.chatSig = '';
      return;
    }
    renderSupportRecent(true);
    renderSupportFaqs(true);
    renderSupportChat(true, false);
  }

  // --------------------------------------------------------------- details

  function openTransaction(btn) {
    const t = state.transactions.find((item) => String(item.id) === String(btn.dataset.id));
    if (!t) return;
    const account = accountById(t.accountId);
    const colors = colorsFor(t.description);

    activeSheet = { key: 'txn', data: { id: t.id } };
    openSheetContent({
      kicker: t.status === 'pending' ? 'Pending transaction' : 'Completed transaction',
      title: t.description,
      body: `
        <div class="txn-detail">
          <span class="txn__ic txn__ic--lg" style="--ic:${colors.ic};--ic-tx:${colors.icTx}">${esc(initials(t.description))}</span>
          <p class="txn-detail__amount amount">${signedMoney(t.amountCents)}</p>
          <p class="txn-detail__when">${esc(whenLabel(t.occurredAt))}</p>
        </div>
        <dl class="facts">
          <div><dt>Status</dt><dd>${esc(t.status === 'pending' ? 'Pending' : 'Completed')}</dd></div>
          <div><dt>Category</dt><dd>${esc(t.category || 'General')}</dd></div>
          <div><dt>Account</dt><dd>${account ? `<span data-i18n-skip>${esc(account.name)}</span> · ${esc(accountNumberLabel(account.accountNumber))}` : 'Account'}</dd></div>
          ${t.counterparty ? `<div><dt>${esc(Number(t.amountCents) > 0 ? 'From' : 'To')}</dt><dd data-i18n-skip>${esc(t.counterparty)}</dd></div>` : ''}
          <div><dt>Reference</dt><dd data-i18n-skip>${esc(t.reference || '—')}</dd></div>
        </dl>
        <button class="btn btn--ghost btn--wide" style="margin:0" data-sheet="support">Report an issue</button>
      `,
    });
    sheetTitle.setAttribute('data-i18n-skip', '');
  }

  // ---------------------------------------------------------------- actions

  async function refresh() {
    await loadOverview();
    renderAll();
  }

  async function submitWire(form) {
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form).entries());
    const amount = dollarsToCents(data.amount);
    if (!amount || amount <= 0) {
      setFormError(form, 'Enter an amount greater than zero.');
      return;
    }
    const account = accountById(data.accountId);
    if (!account) {
      setFormError(form, 'Choose the account to send from.');
      return;
    }
    if (amount > accountAvailable(account)) {
      setFormError(form, 'That is more than the available balance.');
      return;
    }
    const recipientName = String(data.recipientName || '').trim();
    const bankName = String(data.bankName || '').trim();
    if (!recipientName) {
      setFormError(form, 'Enter the recipient name.');
      return;
    }
    if (!bankName) {
      setFormError(form, 'Enter the bank name.');
      return;
    }
    const pin = requirePin(form, data);
    if (!pin) return;
    const button = form.querySelector('button[type="submit"]');
    if (button) button.disabled = true;
    try {
      await api('/api/customer/wires', {
        method: 'POST',
        body: {
          accountId: account.id,
          beneficiaryId: data.beneficiaryId ? Number(data.beneficiaryId) : null,
          recipientName,
          bankName,
          accountType: data.accountType || 'checking',
          recipientAddress: String(data.recipientAddress || '').trim(),
          routingNumber: String(data.routingNumber || '').trim(),
          accountNumber: String(data.accountNumber || '').trim(),
          swiftCode: String(data.swiftCode || '').trim(),
          purpose: String(data.purpose || '').trim(),
          amountCents: amount,
          saveBeneficiary: data.saveBeneficiary === '1',
          pin,
        },
      });
      await refresh();
      showSuccess(
        'Transfer pending',
        i18nText(
          'wirePending',
          { amount: usd(amount), recipient: esc(recipientName) },
          `${usd(amount)} to ${esc(recipientName)} is pending. You can cancel it while it is pending.`,
        ),
      );
    } catch (error) {
      if (error instanceof ApiFailure) setFormError(form, error.message);
      else setFormError(form, 'Could not send the transfer. Try again.');
      if (button) button.disabled = false;
    }
  }

  async function submitLoan(form) {
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form).entries());
    const amount = dollarsToCents(data.amount);
    if (!amount || amount < 10_000) {
      setFormError(form, 'Enter at least $100.');
      return;
    }
    if (amount > 5_000_000) {
      setFormError(form, 'The most you can borrow is $50,000.');
      return;
    }
    const account = accountById(data.accountId);
    if (!account) {
      setFormError(form, 'Choose an account to receive the funds.');
      return;
    }
    const purpose = String(data.purpose || '').trim();
    if (!purpose) {
      setFormError(form, 'Enter what the loan is for.');
      return;
    }
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api('/api/customer/loans', {
        method: 'POST',
        body: {
          accountId: account.id,
          amountCents: amount,
          termMonths: Number(data.termMonths),
          purpose,
        },
      });
      await refresh();
      showSuccess(
        'Loan request received',
        i18nText(
          'loanSubmitted',
          { amount: usd(amount), account: esc(account.name) },
          `Your loan request for ${usd(amount)} is pending. The money will be added to ${esc(account.name)} once it is ready.`,
        ),
      );
    } catch (err) {
      setFormError(form, err.message || 'The loan request could not be sent.');
      button.disabled = false;
    }
  }

  async function submitLoanRepay(form) {
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form).entries());
    const amount = dollarsToCents(data.amount);
    if (!amount || amount <= 0) {
      setFormError(form, 'Enter a payment greater than zero.');
      return;
    }
    const pin = requirePin(form, data);
    if (!pin) return;
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const result = await api(`/api/customer/loans/${data.id}/repay`, {
        method: 'POST',
        body: { amountCents: amount, pin },
      });
      await refresh();
      showSuccess(
        'Loan payment pending',
        i18nText(
          'loanRepayPending',
          { amount: usd(result.amountCents) },
          `Your loan payment of ${usd(result.amountCents)} is pending.`,
        ),
      );
    } catch (err) {
      setFormError(form, err.message || 'The payment could not be submitted.');
      button.disabled = false;
    }
  }

  async function submitCardRequest(form) {
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form).entries());
    const button = form.querySelector('button[type="submit"]');
    if (button) button.disabled = true;
    try {
      await api('/api/customer/card-requests', {
        method: 'POST',
        body: {
          cardBrand: data.cardBrand,
          cardholderName: (data.cardholderName || '').trim(),
        },
      });
      await refresh();
      closeSheet();
      toast('Card request sent.');
    } catch (error) {
      if (error instanceof ApiFailure) setFormError(form, error.message);
      else setFormError(form, 'Could not send the card request. Try again.');
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function submitTransfer(form) {
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form).entries());
    const amount = dollarsToCents(data.amount);
    if (!amount || amount <= 0) {
      setFormError(form, 'Enter an amount greater than zero.');
      return;
    }
    const from = accountById(data.from);
    const to = accountById(data.to);
    if (!from || !to || from.id === to.id) {
      setFormError(form, 'Choose two different accounts.');
      return;
    }
    if (amount > accountAvailable(from)) {
      setFormError(form, 'That is more than the available balance.');
      return;
    }
    const pin = requirePin(form, data);
    if (!pin) return;

    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api('/api/customer/transfers', {
        method: 'POST',
        body: { fromId: from.id, toId: to.id, amountCents: amount, pin },
      });
      await refresh();
      showSuccess('Transfer pending', i18nText('transferPending', { amount: usd(amount), from: esc(from.name), to: esc(to.name) }, `Your transfer of ${usd(amount)} from ${esc(from.name)} to ${esc(to.name)} is pending.`));
    } catch (err) {
      setFormError(form, err.message || 'The transfer could not be submitted.');
      button.disabled = false;
    }
  }

  async function submitSend(form) {
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form).entries());
    const amount = dollarsToCents(data.amount);
    if (!amount || amount <= 0) {
      setFormError(form, 'Enter an amount greater than zero.');
      return;
    }
    const account = accountById(data.accountId);
    if (!account) {
      setFormError(form, 'Choose an account.');
      return;
    }
    const email = String(data.email || '').trim().toLowerCase();
    if (!email) {
      setFormError(form, 'Enter the customer email.');
      return;
    }
    if (amount > accountAvailable(account)) {
      setFormError(form, 'That is more than the available balance.');
      return;
    }
    const pin = requirePin(form, data);
    if (!pin) return;
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api('/api/customer/send', {
        method: 'POST',
        body: { accountId: account.id, amountCents: amount, email, note: String(data.note || '').trim(), pin },
      });
      await refresh();
      showSuccess('Transfer pending', i18nText('sendPending', { amount: usd(amount), email: esc(email), account: esc(account.name) }, `Your transfer of ${usd(amount)} to ${esc(email)} from ${esc(account.name)} is pending.`));
    } catch (err) {
      setFormError(form, err.message || 'The transfer could not be submitted.');
      button.disabled = false;
    }
  }

  async function submitPayment(form) {
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form).entries());
    const amount = dollarsToCents(data.amount);
    if (!amount || amount <= 0) {
      setFormError(form, 'Enter an amount greater than zero.');
      return;
    }
    const account = accountById(data.accountId);
    if (!account) {
      setFormError(form, 'Choose an account.');
      return;
    }
    const payee = payeeById(data.payeeId);
    if (!payee) {
      setFormError(form, 'Choose a payee.');
      return;
    }
    if (amount > accountAvailable(account)) {
      setFormError(form, 'That is more than the available balance.');
      return;
    }

    const pin = requirePin(form, data);
    if (!pin) return;
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api('/api/customer/payments', {
        method: 'POST',
        body: {
          accountId: account.id,
          amountCents: amount,
          kind: 'pay',
          counterparty: payee.name,
          note: String(data.note || '').trim(),
          pin,
        },
      });
      await refresh();
      showSuccess('Payment pending', i18nText('paymentPending', { amount: usd(amount), payee: esc(payee.name), account: esc(account.name) }, `Your payment of ${usd(amount)} to ${esc(payee.name)} from ${esc(account.name)} is pending.`));
    } catch (err) {
      setFormError(form, err.message || 'The payment could not be submitted.');
      button.disabled = false;
    }
  }

  async function submitDeposit(form) {
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form).entries());
    const amount = dollarsToCents(data.amount);
    if (!amount || amount <= 0) {
      setFormError(form, 'Enter an amount greater than zero.');
      return;
    }
    const account = accountById(data.accountId);
    if (!account) {
      setFormError(form, 'Choose an account.');
      return;
    }
    const pin = requirePin(form, data);
    if (!pin) return;
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api('/api/customer/deposits', {
        method: 'POST',
        body: { accountId: account.id, amountCents: amount, checkNumber: String(data.checkNumber || '').trim(), pin },
      });
      await refresh();
      showSuccess('Deposit pending', i18nText('depositPending', { amount: usd(amount), account: esc(account.name) }, `Your deposit of ${usd(amount)} to ${esc(account.name)} is pending.`));
    } catch (err) {
      setFormError(form, err.message || 'The deposit could not be submitted.');
      button.disabled = false;
    }
  }

  async function submitPayee(form) {
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form).entries());
    const name = String(data.name || '').trim();
    if (!name) {
      setFormError(form, 'Enter the payee name.');
      return;
    }
    const body = {
      name,
      category: String(data.category || '').trim() || 'Bills',
      accountRef: String(data.accountRef || '').trim(),
      autopay: Boolean(data.autopay),
    };
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      if (data.id) {
        await api(`/api/customer/payees/${data.id}`, { method: 'PATCH', body });
      } else {
        await api('/api/customer/payees', { method: 'POST', body });
      }
      await refresh();
      closeSheet();
      toast(data.id ? 'Payee saved.' : 'Payee added.');
    } catch (err) {
      setFormError(form, err.message || 'The payee could not be saved.');
      button.disabled = false;
    }
  }

  async function submitScheduled(form) {
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form).entries());
    const amount = dollarsToCents(data.amount);
    if (!amount || amount <= 0) {
      setFormError(form, 'Enter an amount greater than zero.');
      return;
    }
    if (!data.date) {
      setFormError(form, 'Choose the first payment date.');
      return;
    }
    const body = {
      accountId: Number(data.accountId),
      amountCents: amount,
      nextDate: new Date(`${data.date}T09:00:00`).toISOString(),
      cadence: data.cadence,
    };
    if (data.payeeId) body.payeeId = Number(data.payeeId);
    else body.payeeName = String(data.payeeName || '').trim();
    if (!body.payeeId && !body.payeeName) {
      setFormError(form, 'Choose or enter a payee.');
      return;
    }
    const pin = requirePin(form, data);
    if (!pin) return;
    body.pin = pin;
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api('/api/customer/scheduled', { method: 'POST', body });
      await refresh();
      closeSheet();
      toast('Payment scheduled.');
    } catch (err) {
      setFormError(form, err.message || 'The payment could not be scheduled.');
      button.disabled = false;
    }
  }

  async function submitProfile(form) {
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form).entries());
    if (!String(data.name || '').trim()) {
      setFormError(form, 'Enter your name.');
      return;
    }
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const result = await api('/api/customer/profile', {
        method: 'PATCH',
        body: {
          name: data.name,
          phone: data.phone,
          addressLine: data.addressLine,
          city: data.city,
          state: data.state,
          zip: data.zip,
        },
      });
      state.user = result.user;
      renderProfile();
      closeSheet();
      toast('Profile saved.');
    } catch (err) {
      setFormError(form, err.message || 'The profile could not be saved.');
      button.disabled = false;
    }
  }

  async function submitFilter(form) {
    const data = Object.fromEntries(new FormData(form).entries());
    state.filter = {
      accountId: String(data.accountId || ''),
      category: String(data.category || ''),
      q: String(data.q || ''),
    };
    renderActivity();
    closeSheet();
  }

  async function submitBudget(form) {
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form).entries());
    const category = String(data.category || '').trim();
    const limit = dollarsToCents(data.amount);
    if (!category) {
      setFormError(form, 'Enter a category.');
      return;
    }
    if (limit == null || limit <= 0) {
      setFormError(form, 'Enter a monthly limit greater than zero.');
      return;
    }
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api('/api/customer/budgets', { method: 'POST', body: { category, limitCents: limit } });
      await refresh();
      refreshSheet();
      toast('Budget saved.');
    } catch (err) {
      setFormError(form, err.message || 'The budget could not be saved.');
      button.disabled = false;
    }
  }

  async function submitGoal(form) {
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form).entries());
    const amount = dollarsToCents(data.amount);
    if (amount == null || amount < 0) {
      setFormError(form, 'Enter a valid target.');
      return;
    }
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const result = await api('/api/customer/preferences', {
        method: 'POST',
        body: { savingsGoalCents: amount },
      });
      state.user = result.user;
      renderProfile();
      renderPlan();
      closeSheet();
      toast('Savings goal saved.');
    } catch (err) {
      setFormError(form, err.message || 'The goal could not be saved.');
      button.disabled = false;
    }
  }

  async function submitRedeem(form) {
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form).entries());
    const points = Number.parseInt(String(data.points || ''), 10);
    if (!Number.isFinite(points) || points < 500) {
      setFormError(form, 'Redeem at least 500 points.');
      return;
    }
    if (points > Number(state.user.rewardPoints || 0)) {
      setFormError(form, 'That is more than your points balance.');
      return;
    }
    const pin = requirePin(form, data);
    if (!pin) return;
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const result = await api('/api/customer/rewards/redeem', {
        method: 'POST',
        body: { points, accountId: Number(data.accountId), pin },
      });
      await refresh();
      showSuccess('Rewards pending', i18nText('rewardsPending', { points: i18nNumber(points), amount: usd(result.amountCents) }, `Your ${i18nNumber(points)} points for ${usd(result.amountCents)} are pending.`));
    } catch (err) {
      setFormError(form, err.message || 'The points could not be redeemed.');
      button.disabled = false;
    }
  }

  async function submitExternal(form) {
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form).entries());
    if (!String(data.bankName || '').trim()) {
      setFormError(form, 'Enter the bank name.');
      return;
    }
    if (!/^\d{4}$/.test(String(data.accountLast4 || ''))) {
      setFormError(form, 'Enter exactly four digits.');
      return;
    }
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api('/api/customer/external-accounts', {
        method: 'POST',
        body: {
          bankName: data.bankName,
          nickname: data.nickname,
          accountLast4: data.accountLast4,
        },
      });
      await refresh();
      refreshSheet();
      toast('Linked account added.');
    } catch (err) {
      setFormError(form, err.message || 'The account could not be linked.');
      button.disabled = false;
    }
  }

  async function submitExternalTransfer(form) {
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form).entries());
    const amount = dollarsToCents(data.amount);
    if (!amount || amount <= 0) {
      setFormError(form, 'Enter an amount greater than zero.');
      return;
    }
    const account = accountById(data.accountId);
    if (!account) {
      setFormError(form, 'Choose an account.');
      return;
    }
    if (amount > accountAvailable(account)) {
      setFormError(form, 'That is more than the available balance.');
      return;
    }
    const pin = requirePin(form, data);
    if (!pin) return;
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api('/api/customer/external-transfer', {
        method: 'POST',
        body: { accountId: account.id, externalId: Number(data.externalId), amountCents: amount, pin },
      });
      await refresh();
      showSuccess('Transfer pending', i18nText('externalPending', { amount: usd(amount), account: esc(account.name) }, `Your transfer of ${usd(amount)} from ${esc(account.name)} to the linked account is pending.`));
    } catch (err) {
      setFormError(form, err.message || 'The transfer could not be submitted.');
      button.disabled = false;
    }
  }

  async function submitPin(form) {
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form).entries());
    const pin = String(data.pin || '').trim();
    if (!/^\d{4}$/.test(pin)) {
      setFormError(form, 'Choose a 4-digit PIN.');
      return;
    }
    if (!data.password) {
      setFormError(form, 'Enter your sign-in password.');
      return;
    }
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api('/api/customer/pin', {
        method: 'POST',
        body: { pin, password: data.password },
      });
      state.user.pinSet = true;
      renderProfile();
      showSuccess('Transaction PIN saved', 'You will enter this PIN every time money moves from your account.');
    } catch (err) {
      setFormError(form, err.message || 'The PIN could not be saved.');
      button.disabled = false;
    }
  }

  async function submitPassword(form) {
    clearFormError(form);
    const data = Object.fromEntries(new FormData(form).entries());
    if (!data.current) {
      setFormError(form, 'Enter your current password.');
      return;
    }
    if (String(data.next || '').length < 8) {
      setFormError(form, 'Use at least 8 characters.');
      return;
    }
    if (data.next !== data.confirm) {
      setFormError(form, 'The new passwords do not match.');
      return;
    }

    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api('/api/auth/change-password', {
        method: 'POST',
        body: { currentPassword: data.current, newPassword: data.next },
      });
      state.user.mustChangePassword = false;
      renderProfile();
      showSuccess('Password updated', 'Use your new password the next time you sign in. Other sessions were signed out.');
    } catch (err) {
      setFormError(form, err.message || 'The password could not be changed.');
      button.disabled = false;
    }
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('The photo could not be read.'));
      reader.readAsDataURL(file);
    });
  }

  async function resizeAvatar(file) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) {
      throw new Error('Choose a JPEG, PNG or WebP photo.');
    }
    if (file.size > 10_000_000) {
      throw new Error('Choose a photo smaller than 10 MB.');
    }
    const dataUrl = await readFileAsDataUrl(file);
    const image = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('The photo could not be read.'));
      img.src = dataUrl;
    });
    const max = 512;
    const scale = Math.min(1, max / Math.max(image.width || 1, image.height || 1));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round((image.width || 1) * scale));
    canvas.height = Math.max(1, Math.round((image.height || 1) * scale));
    const context = canvas.getContext('2d');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.86);
  }

  async function uploadAvatar(file) {
    try {
      const dataUrl = await resizeAvatar(file);
      const result = await api('/api/customer/avatar', { method: 'PATCH', body: { dataUrl } });
      state.user = result.user;
      renderProfile();
      refreshSheet();
      toast(i18nText('photoSaved', {}, 'Profile photo saved.'));
    } catch (err) {
      toast(err.message || 'The photo could not be saved.');
    }
  }

  async function removeAvatar() {
    try {
      const result = await api('/api/customer/avatar', { method: 'DELETE' });
      state.user = result.user;
      renderProfile();
      refreshSheet();
      toast(i18nText('photoRemoved', {}, 'Profile photo removed.'));
    } catch (err) {
      toast(err.message || 'The photo could not be removed.');
    }
  }

  async function copyAccountNumber(value) {
    const digits = String(value || '').replace(/\D/g, '');
    if (!digits) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(digits);
      } else {
        const box = document.createElement('textarea');
        box.value = digits;
        box.setAttribute('readonly', '');
        box.style.position = 'fixed';
        box.style.opacity = '0';
        document.body.appendChild(box);
        box.select();
        document.execCommand('copy');
        document.body.removeChild(box);
      }
      toast(i18nText('accountCopied', {}, 'Account number copied.'));
    } catch (err) {
      toast(`${i18nText('accountNumber', {}, 'Account number')}: ${digits}`);
    }
  }

  async function signOut() {
    const button = document.getElementById('signOutBtn');
    if (button) button.disabled = true;
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch (err) {
      // Leave for the sign-in screen either way.
    }
    window.location.href = '/login';
  }

  async function savePreference(patch) {
    try {
      const result = await api('/api/customer/preferences', { method: 'POST', body: patch });
      state.user = result.user;
      renderProfile();
    } catch (err) {
      toast(err.message || 'The preference could not be saved.');
      renderProfile();
    }
  }

  async function runAction(action) {
    const kind = action.dataset.action;
    if (kind === 'pick-avatar') {
      const input = document.getElementById('avatarInput');
      if (input) input.click();
      return;
    }
    if (kind === 'remove-avatar') {
      await removeAvatar();
      return;
    }
    if (kind === 'copy-account') {
      await copyAccountNumber(action.dataset.number);
      return;
    }
    if (kind === 'clear-filter') {
      state.filter = { accountId: '', category: '', q: '' };
      renderActivity();
      return;
    }
    if (kind === 'delete-scheduled') {
      try {
        await api(`/api/customer/scheduled/${action.dataset.id}`, { method: 'DELETE' });
        await refresh();
        toast('Scheduled payment cancelled.');
      } catch (err) {
        toast(err.message || 'Could not cancel the payment.');
      }
      return;
    }
    if (kind === 'delete-payee') {
      try {
        await api(`/api/customer/payees/${action.dataset.id}`, { method: 'DELETE' });
        await refresh();
        closeSheet();
        toast('Payee removed.');
      } catch (err) {
        toast(err.message || 'Could not remove the payee.');
      }
      return;
    }
    if (kind === 'remove-beneficiary') {
      try {
        await api(`/api/customer/beneficiaries/${action.dataset.id}`, { method: 'DELETE' });
        await refresh();
        openSheet('wire');
        toast('Recipient removed.');
      } catch (err) {
        toast(err.message || 'Could not remove the recipient.');
      }
      return;
    }
    if (kind === 'delete-budget') {
      try {
        await api(`/api/customer/budgets/${encodeURIComponent(action.dataset.category)}`, { method: 'DELETE' });
        await refresh();
        refreshSheet();
        toast('Budget removed.');
      } catch (err) {
        toast(err.message || 'Could not remove the budget.');
      }
      return;
    }
    if (kind === 'delete-external') {
      try {
        await api(`/api/customer/external-accounts/${action.dataset.id}`, { method: 'DELETE' });
        await refresh();
        refreshSheet();
        toast('Linked account removed.');
      } catch (err) {
        toast(err.message || 'Could not remove the account.');
      }
      return;
    }
    if (kind === 'revoke-session') {
      try {
        await api('/api/customer/sessions/revoke', { method: 'POST', body: { id: action.dataset.id } });
        await refresh();
        refreshSheet();
        toast('Session signed out.');
      } catch (err) {
        toast(err.message || 'Could not sign out that session.');
      }
      return;
    }
    if (kind === 'read-notification' || kind === 'read-notifications') {
      try {
        const body = kind === 'read-notification' ? { id: Number(action.dataset.id) } : {};
        await api('/api/customer/notifications/read', { method: 'POST', body });
        await refresh();
        refreshSheet();
      } catch (err) {
        toast(err.message || 'Could not update alerts.');
      }
      return;
    }
    if (kind === 'toggle-offer') {
      try {
        const result = await api(`/api/customer/offers/${action.dataset.key}/activate`, { method: 'POST' });
        await refresh();
        toast(result.activated ? 'Offer activated.' : 'Offer turned off.');
      } catch (err) {
        toast(err.message || 'Could not update the offer.');
      }
      return;
    }
    if (kind === 'cancel-wire') {
      try {
        await api(`/api/customer/wires/${action.dataset.id}/cancel`, { method: 'POST' });
        await refresh();
        toast('Wire cancelled.');
      } catch (err) {
        toast(err.message || 'Could not cancel the wire.');
      }
      return;
    }
    if (kind === 'cancel-card-request') {
      try {
        await api(`/api/customer/card-requests/${action.dataset.id}/cancel`, { method: 'POST' });
        await refresh();
        toast('Card request withdrawn.');
      } catch (err) {
        toast(err.message || 'Could not withdraw the card request.');
      }
      return;
    }
    if (kind === 'cancel-loan') {
      try {
        await api(`/api/customer/loans/${action.dataset.id}/cancel`, { method: 'POST' });
        await refresh();
        toast('Loan request withdrawn.');
      } catch (err) {
        toast(err.message || 'Could not withdraw the loan request.');
      }
      return;
    }
    if (kind === 'lock-card') {
      const locked = action.dataset.locked === 'true';
      try {
        await api(`/api/customer/accounts/${action.dataset.id}/lock`, { method: 'POST', body: { locked } });
        await refresh();
        toast(locked ? 'Card locked.' : 'Card unlocked.');
      } catch (err) {
        toast(err.message || 'Could not update the card.');
      }
    }
  }

  // -------------------------------------------------------------- listeners

  document.addEventListener('click', (event) => {
    const nav = event.target.closest('[data-screen]');
    if (nav) {
      event.preventDefault();
      showScreen(nav.dataset.screen);
      return;
    }

    const supportOpen = event.target.closest('[data-support-open]');
    if (supportOpen) {
      event.preventDefault();
      openSupport(supportOpen.dataset.supportOpen || 'center');
      return;
    }

    if (event.target.closest('[data-support-close]')) {
      closeSupport();
      return;
    }

    const supportScreenBtn = event.target.closest('[data-support-screen-btn]');
    if (supportScreenBtn) {
      const view = supportScreenBtn.dataset.supportScreenBtn;
      if (view === 'more') {
        closeSupport({ restoreFocus: false });
        showScreen('more');
      } else {
        showSupportScreen(view);
      }
      return;
    }

    const supportTicketBtn = event.target.closest('[data-support-ticket]');
    if (supportTicketBtn) {
      openSupportTicket(supportTicketBtn.dataset.supportTicket);
      return;
    }

    const supportCategoryBtn = event.target.closest('[data-support-category]');
    if (supportCategoryBtn) {
      startNewSupportConversation(supportCategoryBtn.dataset.supportCategory);
      return;
    }

    if (event.target.closest('[data-support-open-sheet]')) {
      openSupportCategorySheet();
      return;
    }

    const supportFaqTab = event.target.closest('[data-support-faq-tab]');
    if (supportFaqTab) {
      supportUi.faqTab = supportFaqTab.dataset.supportFaqTab || 'popular';
      supportUi.faqOpenId = null;
      renderSupportFaqs(true);
      return;
    }

    const supportFaq = event.target.closest('[data-support-faq]');
    if (supportFaq) {
      const id = Number(supportFaq.dataset.supportFaq);
      supportUi.faqOpenId = Number(supportUi.faqOpenId) === id ? null : id;
      renderSupportFaqs(true);
      return;
    }

    if (event.target.closest('[data-support-scroll-faq]')) {
      scrollSupportToFaq();
      return;
    }

    const supportPrompt = event.target.closest('[data-support-suggest], [data-support-quick]');
    if (supportPrompt) {
      sendSupportMessage(supportPrompt.textContent || '');
      return;
    }

    const txn = event.target.closest('[data-txn]');
    if (txn) {
      openTransaction(txn);
      return;
    }

    const action = event.target.closest('[data-action]');
    if (action) {
      runAction(action);
      return;
    }

    const opener = event.target.closest('[data-sheet]');
    if (opener) {
      openSheet(opener.dataset.sheet, opener.dataset);
      return;
    }

    if (event.target.closest('[data-close]')) {
      closeSheet();
      return;
    }

    if (event.target.closest('#eyeBtn')) {
      toggleMoney();
      return;
    }

    if (event.target.closest('#signOutBtn')) {
      signOut();
    }
  });

  document.addEventListener('submit', (event) => {
    const form = event.target.closest('form[data-form]');
    if (!form) return;
    event.preventDefault();
    const kind = form.dataset.form;
    if (kind === 'transfer') submitTransfer(form);
    else if (kind === 'wire') submitWire(form);
    else if (kind === 'loan') submitLoan(form);
    else if (kind === 'loan-repay') submitLoanRepay(form);
    else if (kind === 'card-request') submitCardRequest(form);
    else if (kind === 'send') submitSend(form);
    else if (kind === 'pay') submitPayment(form);
    else if (kind === 'deposit') submitDeposit(form);
    else if (kind === 'payee') submitPayee(form);
    else if (kind === 'scheduled') submitScheduled(form);
    else if (kind === 'profile') submitProfile(form);
    else if (kind === 'filter') submitFilter(form);
    else if (kind === 'budget') submitBudget(form);
    else if (kind === 'goal') submitGoal(form);
    else if (kind === 'redeem') submitRedeem(form);
    else if (kind === 'external') submitExternal(form);
    else if (kind === 'external-transfer') submitExternalTransfer(form);
    else if (kind === 'password') submitPassword(form);
    else if (kind === 'pin') submitPin(form);
  });

  document.addEventListener('input', (event) => {
    if (!event.target || event.target.id !== 'supportChatInput') return;
    if (supportUi.activeTicketId == null) return;
    const now = Date.now();
    if (now - supportTypingPingAt < 1500) return;
    supportTypingPingAt = now;
    api(`/api/customer/support/${supportUi.activeTicketId}/typing`, { method: 'POST' }).catch(() => {});
  });

  if (supportChatFormEl) {
    supportChatFormEl.addEventListener('submit', (event) => {
      event.preventDefault();
      const input = supportChatInputEl;
      if (!input) return;
      const text = input.value;
      if (!text.trim()) {
        input.focus();
        return;
      }
      sendSupportMessage(text);
    });
  }

  document.addEventListener('change', (event) => {
    const target = event.target;
    if (target.id === 'hideBalancesToggle') {
      savePreference({ hideBalances: target.checked });
      if (target.checked) toggleMoney(true);
    } else if (target.id === 'activityAlertsToggle') {
      savePreference({ activityAlerts: target.checked });
    } else if (target.id === 'avatarInput' && target.files && target.files[0]) {
      uploadAvatar(target.files[0]);
      target.value = '';
    }
  });

  scrim.addEventListener('click', closeSheet);
  sheetClose.addEventListener('click', closeSheet);
  if (supportCatScrimEl) supportCatScrimEl.addEventListener('click', closeSupportCategorySheet);
  if (supportCatCloseEl) supportCatCloseEl.addEventListener('click', closeSupportCategorySheet);

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (supportUi.sheetOpen) {
      closeSupportCategorySheet();
      return;
    }
    if (supportUi.open) {
      closeSupport();
      return;
    }
    if (sheet.classList.contains('is-open')) closeSheet();
  });

  document.addEventListener('futurebank:language', renderSupportLanguage);

  window.addEventListener('hashchange', () => {
    const name = window.location.hash.replace('#', '');
    if (name) showScreen(name);
  });

  // Refresh the dashboard when the app comes back into view, so decisions the
  // bank makes elsewhere (wires, cards, deposits) show up without a reload.
  let refreshing = false;
  async function refreshQuietly() {
    if (refreshing || state.loading || document.hidden) return;
    refreshing = true;
    try {
      await refresh();
    } catch (err) {
      // Keep the last good view and let the next action surface the error.
    } finally {
      refreshing = false;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshQuietly();
  });
  window.addEventListener('focus', refreshQuietly);

  // ------------------------------------------------------------------- boot

  async function boot() {
    try {
      await loadOverview();
    } catch (err) {
      if (err instanceof ApiFailure && window.location.pathname !== '/login') {
        toastEl.textContent = err.message;
        toastEl.classList.add('is-on');
      }
      return;
    }
    renderAll();
    startSupportPoll();
    pollSupport(true);
    if (window.FBi18n) {
      if (state.user && state.user.language) {
        syncingLanguage = true;
        FBi18n.setLanguage(state.user.language);
        syncingLanguage = false;
      }
      FBi18n.onChange((code) => {
        if (syncingLanguage || !state.user) return;
        savePreference({ language: code });
      });
    }
    if (state.user && state.user.hideBalances) toggleMoney(true);
    if (state.user && state.user.mustChangePassword) {
      window.setTimeout(() => openSheet('password'), 350);
    }
  }

  boot();
})();
