(() => {
  'use strict';

  // ------------------------------------------------------------------ utils

  const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[c]);

  const usd = (cents) => {
    const value = Number(cents || 0) / 100;
    return value.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  };

  const signedUsd = (cents) => {
    const value = Number(cents || 0);
    return (value > 0 ? '+' : value < 0 ? '−' : '') + usd(Math.abs(value));
  };

  const initials = (name) => {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return 'FB';
    return (parts[0][0] + (parts[1] ? parts[1][0] : parts[0][1] || '')).toUpperCase();
  };

  const typeLabel = (type) => ({ checking: 'Checking', savings: 'Savings', card: 'Credit card' }[type] || type);

  const brandLabel = (brand) => ({
    visa: 'Visa',
    mastercard: 'Mastercard',
    amex: 'American Express',
    discover: 'Discover',
    other: 'Futurebank',
  }[brand] || brand || 'Card');

  const accountNumberLabel = (value) => String(value || '')
    .replace(/\D/g, '')
    .replace(/(\d{4})(?=\d)/g, '$1 ');

  const cardBrandLabel = (brand) => ({
    visa: 'Visa',
    mastercard: 'Mastercard',
    amex: 'American Express',
    discover: 'Discover',
    other: 'Card',
  }[brand] || 'Card');

  const SUPPORT_TOPIC_LABELS = {
    transfers: 'Transfers',
    cards: 'Cards & payments',
    account: 'Account & deposits',
    bills: 'Bills & loans',
    fraud: 'Report fraud',
    other: 'General',
  };

  const FAQ_LANGUAGES = [
    { code: 'en', label: 'English' },
    { code: 'es', label: 'Español' },
    { code: 'fr', label: 'Français' },
    { code: 'de', label: 'Deutsch' },
    { code: 'vi', label: 'Tiếng Việt' },
    { code: 'th', label: 'ไทย' },
  ];

  const topicLabel = (category) => SUPPORT_TOPIC_LABELS[category] || SUPPORT_TOPIC_LABELS.other;

  const shortDate = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  };

  const dateTime = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ' · ' +
      d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  };

  const toLocalInput = (iso) => {
    const d = iso ? new Date(iso) : new Date();
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  const dollarsToCents = (raw) => {
    const text = String(raw == null ? '' : raw).replace(/[$,\s]/g, '').replace(/[−–]/g, '-');
    if (!text) return null;
    if (!/^-?\d*(\.\d{0,2})?$/.test(text)) return null;
    const value = Number.parseFloat(text);
    return Number.isFinite(value) ? Math.round(value * 100) : null;
  };

  const centsToInput = (cents) => (Number(cents || 0) / 100).toFixed(2);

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
      throw new ApiFailure('Cannot reach the server. Check that it is running.');
    }
    let data = null;
    try {
      data = await response.json();
    } catch (err) {
      data = null;
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        window.location.href = '/admin/login';
        throw new ApiFailure('Your session ended. Sign in again.');
      }
      throw new ApiFailure((data && data.error) || 'Something went wrong. Try again.');
    }
    return data || {};
  }

  // ------------------------------------------------------------------ state

  const state = {
    user: null,
    view: 'overview',
    customers: [],
    accounts: [],
    accountCustomers: [],
    expandedCustomers: new Set(),
    transactions: [],
    audit: [],
    support: [],
    supportUnread: 0,
    supportListSig: '',
    openTicketId: null,
    faqs: [],
    security: null,
    deposits: [],
    wires: [],
    moneyRequests: [],
    cardRequests: [],
    loans: [],
    investmentPlans: [],
    investmentTransfers: [],
    investments: [],
    fundingDetails: null,
    supportMacros: [],
    ticketAttachment: null,
  };

  const els = {
    body: document.body,
    sidebar: document.getElementById('sidebar'),
    sidebarScrim: document.getElementById('sidebarScrim'),
    menuBtn: document.getElementById('menuBtn'),
    logoutBtn: document.getElementById('logoutBtn'),
    sidebarName: document.getElementById('sidebarName'),
    sidebarAvatar: document.getElementById('sidebarAvatar'),
    topAvatar: document.getElementById('topAvatar'),
    viewEyebrow: document.getElementById('viewEyebrow'),
    viewTitle: document.getElementById('viewTitle'),
    statGrid: document.getElementById('statGrid'),
    recentAccounts: document.getElementById('recentAccounts'),
    recentAudit: document.getElementById('recentAudit'),
    customersTable: document.getElementById('customersTable'),
    accountsTable: document.getElementById('accountsTable'),
    cardsTable: document.getElementById('cardsTable'),
    txnsTable: document.getElementById('txnsTable'),
    auditList: document.getElementById('auditList'),
    depositList: document.getElementById('depositList'),
    wireList: document.getElementById('wireList'),
    moneyRequestList: document.getElementById('moneyRequestList'),
    cardRequestList: document.getElementById('cardRequestList'),
    loanList: document.getElementById('loanList'),
    investmentList: document.getElementById('investmentList'),
    investmentTransferList: document.getElementById('investmentTransferList'),
    investmentPlanList: document.getElementById('investmentPlanList'),
    fundingDetailsForm: document.getElementById('fundingDetailsForm'),
    fundingDetailsMeta: document.getElementById('fundingDetailsMeta'),
    supportList: document.getElementById('supportList'),
    supportCategoryFilter: document.getElementById('supportCategoryFilter'),
    supportSummary: document.getElementById('supportSummary'),
    faqList: document.getElementById('faqList'),
    faqCategoryFilter: document.getElementById('faqCategoryFilter'),
    newFaqBtn: document.getElementById('newFaqBtn'),
    recoveryHealth: document.getElementById('recoveryHealth'),
    securitySummary: document.getElementById('securitySummary'),
    customerSearch: document.getElementById('customerSearch'),
    accountSearch: document.getElementById('accountSearch'),
    accountStatus: document.getElementById('accountStatus'),
    cardSearch: document.getElementById('cardSearch'),
    txnSearch: document.getElementById('txnSearch'),
    txnStatus: document.getElementById('txnStatus'),
    modal: document.getElementById('modal'),
    modalKicker: document.getElementById('modalKicker'),
    modalTitle: document.getElementById('modalTitle'),
    modalBody: document.getElementById('modalBody'),
    toast: document.getElementById('toast'),
  };

  const VIEWS = {
    overview: { title: 'Overview', eyebrow: 'Operations' },
    customers: { title: 'Customers', eyebrow: 'Customer records' },
    accounts: { title: 'Accounts', eyebrow: 'Product ledger' },
    cards: { title: 'Cards', eyebrow: 'Credit cards' },
    transactions: { title: 'Transactions', eyebrow: 'Money movement' },
    wires: { title: 'Wires', eyebrow: 'Outbound queue' },
    payments: { title: 'Payments', eyebrow: 'Processing queue' },
    'card-requests': { title: 'Card requests', eyebrow: 'Review queue' },
    loans: { title: 'Loans', eyebrow: 'Review queue' },
    investments: { title: 'Investments', eyebrow: 'Investment queue' },
    'investment-wallet': { title: 'Investment wallet', eyebrow: 'Wallet queue' },
    funding: { title: 'Funding details', eyebrow: 'Bank transfer instructions' },
    'investment-plans': { title: 'Investment plans', eyebrow: 'Product catalogue' },
    deposits: { title: 'Deposits', eyebrow: 'Review queue' },
    support: { title: 'Support', eyebrow: 'Customer inbox' },
    faqs: { title: 'FAQs', eyebrow: 'Help centre' },
    security: { title: 'Security', eyebrow: 'Admin protection' },
    audit: { title: 'Audit log', eyebrow: 'Governance' },
  };

  const toastTimers = { id: 0 };

  function toast(message, isError = false) {
    els.toast.textContent = message;
    els.toast.classList.toggle('is-error', Boolean(isError));
    els.toast.classList.add('is-on');
    window.clearTimeout(toastTimers.id);
    toastTimers.id = window.setTimeout(() => els.toast.classList.remove('is-on'), 3200);
  }

  // ------------------------------------------------------------------ modal

  let lastFocus = null;
  let recoveryModalCodes = [];

  function openModal({ kicker = '', title = '', body = '', focus = '', wide = false }) {
    lastFocus = document.activeElement;
    els.modalKicker.textContent = kicker;
    els.modalTitle.textContent = title;
    els.modalBody.innerHTML = body;
    const panel = els.modal.querySelector('.modal__panel');
    if (panel) panel.classList.toggle('modal__panel--wide', Boolean(wide));
    els.modal.classList.add('is-open');
    els.modal.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
    const target = (focus && els.modal.querySelector(focus))
      || els.modal.querySelector('input:not([type="hidden"]), select, textarea, button');
    if (target) window.setTimeout(() => target.focus({ preventScroll: true }), 40);
  }

  function closeModal() {
    if (!els.modal.classList.contains('is-open')) return;
    state.openTicketId = null;
    state.ticketAttachment = null;
    recoveryModalCodes = [];
    els.modal.classList.remove('is-open');
    els.modal.setAttribute('aria-hidden', 'true');
    els.modalBody.innerHTML = '';
    const panel = els.modal.querySelector('.modal__panel');
    if (panel) panel.classList.remove('modal__panel--wide');
    document.body.style.overflow = '';
    if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus({ preventScroll: true });
    lastFocus = null;
  }

  function setInlineError(form, message) {
    const box = form.querySelector('.form-error');
    if (!box) return;
    box.textContent = message || '';
    box.hidden = !message;
  }

  function formError(message) {
    const box = els.modalBody.querySelector('.form-error');
    if (!box) return;
    box.textContent = message;
    box.hidden = false;
  }

  function clearFormError() {
    const box = els.modalBody.querySelector('.form-error');
    if (box) box.hidden = true;
  }

  function confirmDialog({ kicker = 'Confirm', title, message, confirmLabel = 'Confirm', danger = false, onConfirm }) {
    openModal({
      kicker,
      title,
      body: `
        <div class="confirm-copy">${message}</div>
        <div class="form-actions" style="margin-top:16px">
          <button class="btn btn--ghost" type="button" data-action="modal-close">Cancel</button>
          <button class="btn ${danger ? 'btn--danger' : 'btn--primary'}" type="button" data-confirm-action>${esc(confirmLabel)}</button>
        </div>`,
    });
    const button = els.modalBody.querySelector('[data-confirm-action]');
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        const keepOpen = await onConfirm();
        if (keepOpen !== 'keep-open') closeModal();
      } catch (err) {
        toast(err.message || 'Action failed.', true);
        button.disabled = false;
      }
    });
  }

  function showTempPassword({ name, email, password }) {
    openModal({
      kicker: 'Temporary password',
      title: 'Share this once',
      body: `
        <div class="temp-password">
          <p><strong>${esc(name || 'Customer')}</strong><br>${esc(email || '')}</p>
          <code id="tempPasswordValue">${esc(password)}</code>
          <p>This password is shown once. The customer must change it after signing in.</p>
        </div>
        <div class="form-actions" style="margin-top:14px">
          <button class="btn btn--ghost" type="button" data-copy-password>Copy password</button>
          <button class="btn btn--primary" type="button" data-action="modal-close">Done</button>
        </div>`,
    });
  }

  // ------------------------------------------------------------------- nav

  function setSidebar(open) {
    els.body.classList.toggle('sidebar-open', Boolean(open));
  }

  function showView(name, { load = true } = {}) {
    if (!VIEWS[name]) name = 'overview';
    state.view = name;
    document.querySelectorAll('.view').forEach((view) => {
      view.classList.toggle('is-active', view.id === `view-${name}`);
    });
    document.querySelectorAll('.nav-item').forEach((item) => {
      item.classList.toggle('is-active', item.dataset.view === name);
    });
    els.viewTitle.textContent = VIEWS[name].title;
    els.viewEyebrow.textContent = VIEWS[name].eyebrow;
    setSidebar(false);
    window.scrollTo(0, 0);
    if (load) refreshView(name);
    if (window.location.hash !== `#${name}`) {
      try {
        window.history.replaceState(null, '', `#${name}`);
      } catch (err) {
        // ignore
      }
    }
  }

  async function refreshView(name) {
    try {
      if (name === 'overview') await loadOverview();
      else if (name === 'customers') await loadCustomers();
      else if (name === 'accounts') await loadAccounts();
      else if (name === 'cards') await loadCards();
      else if (name === 'transactions') await loadTransactions();
      else if (name === 'wires') await loadWires();
      else if (name === 'payments') await loadMoneyRequests();
      else if (name === 'card-requests') await loadCardRequests();
      else if (name === 'loans') await loadLoans();
      else if (name === 'investments') await loadInvestments();
      else if (name === 'investment-wallet') await loadInvestmentTransfers();
      else if (name === 'funding') await loadFundingDetails();
      else if (name === 'investment-plans') await loadInvestmentPlans();
      else if (name === 'deposits') await loadDeposits();
      else if (name === 'support') await loadSupport();
      else if (name === 'faqs') await loadFaqs();
      else if (name === 'security') await loadSecurity();
      else if (name === 'audit') await loadAudit();
    } catch (err) {
      toast(err.message || 'Could not load this view.', true);
    }
  }

  // --------------------------------------------------------------- overview

  async function loadOverview() {
    const data = await api('/api/admin/overview');
    const stats = data.stats || {};
    const customers = Number(stats.customers || 0);
    const activeCustomers = Number(stats.activeCustomers || 0);
    const accounts = Number(stats.accounts || 0);
    const activeAccounts = Number(stats.activeAccounts || 0);
    const frozenAccounts = Number(stats.frozenAccounts || 0);
    const pending = Number(stats.pendingTransactions || 0);
    const pendingWallet = Number(stats.pendingInvestmentTransfers || 0);
    const pendingInvestments = Number(stats.pendingInvestments || 0);
    const activeInvestments = Number(stats.activeInvestments || 0);
    const maturedInvestments = Number(stats.maturedInvestments || 0);
    const cards = [
      {
        label: 'Customers',
        value: String(customers),
        foot: `${activeCustomers} active · ${customers - activeCustomers} suspended`,
        accent: true,
      },
      {
        label: 'Accounts',
        value: String(accounts),
        foot: `${activeAccounts} active · ${frozenAccounts} frozen`,
      },
      {
        label: 'Ledger balance',
        value: usd(stats.totalBalanceCents),
        foot: 'Across open accounts',
      },
      {
        label: 'Pending',
        value: String(pending),
        foot: `${Number(stats.pendingDeposits || 0)} deposits · ${Number(stats.pendingMoneyRequests || 0)} payments · ${Number(stats.pendingWires || 0)} wires · ${Number(stats.pendingLoans || 0)} loans · ${Number(stats.pendingCardRequests || 0)} cards · ${pendingWallet} wallet · ${pendingInvestments} investments · ${Number(stats.openTickets || 0)} tickets`,
      },
      {
        label: 'Investment wallet',
        value: usd(stats.investmentWalletBalanceCents),
        foot: `${pendingWallet} wallet request${pendingWallet === 1 ? '' : 's'} · ${pendingInvestments} investment${pendingInvestments === 1 ? '' : 's'} pending`,
      },
      {
        label: 'Investments',
        value: String(activeInvestments),
        foot: `${activeInvestments} active · ${maturedInvestments} matured · ${pendingInvestments} pending`,
      },
    ];
    els.statGrid.innerHTML = cards.map((card) => `
      <div class="stat${card.accent ? ' stat--accent' : ''}">
        <p class="stat__label">${esc(card.label)}</p>
        <p class="stat__value">${esc(card.value)}</p>
        <p class="stat__foot">${esc(card.foot)}</p>
      </div>`).join('');

    const recentAccounts = data.recentAccounts || [];
    els.recentAccounts.innerHTML = recentAccounts.length ? `
      <ul class="mini-list">
        ${recentAccounts.map((a) => `
          <li>
            <span class="entity-mark${a.type === 'savings' ? ' entity-mark--green' : ''}">${esc(typeLabel(a.type).slice(0, 2).toUpperCase())}</span>
            <span class="mini-list__main">
              <span class="mini-list__name">${esc(a.name)} ••${esc(a.last4)}</span>
              <span class="mini-list__meta">${esc(a.ownerName || '')} · ${esc(typeLabel(a.type))}${a.status && a.status !== 'active' ? ' · ' + esc(a.status) : ''}</span>
            </span>
            <span class="mini-list__amt">${esc(signedUsd(a.balanceCents))}</span>
          </li>`).join('')}
      </ul>` : '<p class="table-empty">No accounts yet.</p>';

    els.recentAudit.innerHTML = auditItems(data.recentAudit || [], 6);
  }

  function auditItems(rows, limit) {
    const list = (rows || []).slice(0, limit || rows.length);
    if (!list.length) return '<p class="table-empty">No admin activity yet.</p>';
    return list.map((entry) => `
      <div class="audit-item">
        <span class="audit-dot" aria-hidden="true"></span>
        <div class="audit-item__main">
          <p class="audit-item__action">${esc(entry.action)}</p>
          <p class="audit-item__meta">${esc(entry.actorName || 'System')} · ${esc(dateTime(entry.createdAt))}${entry.detail ? ' · ' + esc(entry.detail) : ''}</p>
        </div>
      </div>`).join('');
  }

  // -------------------------------------------------------------- customers

  async function loadCustomers() {
    const q = (els.customerSearch.value || '').trim();
    const data = await api(`/api/admin/customers${q ? `?q=${encodeURIComponent(q)}` : ''}`);
    state.customers = data.customers || [];
    renderCustomers();
  }

  function renderCustomers() {
    const rows = state.customers;
    if (!rows.length) {
      els.customersTable.innerHTML = '<p class="table-empty">No customers match this search.</p>';
      return;
    }
    els.customersTable.innerHTML = `
      <table class="data">
        <thead>
          <tr>
            <th>Customer</th><th>Phone</th><th>Accounts</th><th>Balance</th>
            <th>Status</th><th>Last sign-in</th><th>Actions</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map((c) => {
            const active = c.status === 'active';
            return `
              <tr>
                <td>
                  <div class="cell-entity">
                    <span class="entity-mark">${esc(initials(c.name))}</span>
                    <span class="cell-entity__main">
                      <span class="cell-entity__name">${esc(c.name)}${c.mustChangePassword ? ' <span class="pill pill--pending">Temp</span>' : ''}</span>
                      <span class="cell-entity__meta">${esc(c.email)}</span>
                    </span>
                  </div>
                </td>
                <td>${esc(c.phone || '—')}</td>
                <td>${esc(c.accountCount)}</td>
                <td class="money">${esc(usd(c.totalBalanceCents))}</td>
                <td><span class="pill pill--${active ? 'active' : 'suspended'}">${active ? 'Active' : 'Suspended'}</span></td>
                <td>${esc(c.lastLoginAt ? dateTime(c.lastLoginAt) : 'Never')}</td>
                <td>
                  <div class="row-actions">
                    <button type="button" data-action="detail-customer" data-id="${c.id}">View</button>
                    <button type="button" data-action="edit-customer" data-id="${c.id}">Edit</button>
                    <button type="button" data-action="reset-customer" data-id="${c.id}">Reset password</button>
                    <button type="button" class="is-danger" data-action="toggle-customer" data-id="${c.id}" data-status="${active ? 'suspended' : 'active'}">${active ? 'Suspend' : 'Reactivate'}</button>
                  </div>
                </td>
              </tr>`;
          }).join('')}
        </tbody>
      </table>`;
  }

  function customerForm(customer) {
    const c = customer || {};
    const editing = Boolean(c.id);
    return `
      <form class="form" data-form="customer" novalidate>
        <input type="hidden" name="id" value="${editing ? c.id : ''}">
        <label class="field">
          <span>Full name</span>
          <input name="name" value="${esc(c.name || '')}" placeholder="Alex Morgan" autocomplete="off" required>
        </label>
        <label class="field">
          <span>Email</span>
          <input name="email" type="email" value="${esc(c.email || '')}" placeholder="alex@example.com" autocomplete="off" required>
        </label>
        <label class="field">
          <span>Phone</span>
          <input name="phone" value="${esc(c.phone || '')}" placeholder="+1 (555) 010-0000" autocomplete="off">
        </label>
        ${editing ? `
          <label class="field">
            <span>Status</span>
            <select name="status">
              <option value="active"${c.status === 'active' ? ' selected' : ''}>Active</option>
              <option value="suspended"${c.status === 'suspended' ? ' selected' : ''}>Suspended</option>
            </select>
          </label>` : '<p class="fine">A temporary password is generated when you create the profile. Share it with the customer once; they must change it at first sign-in.</p>'}
        <p class="form-error" role="alert" hidden></p>
        <div class="form-actions">
          <button class="btn btn--ghost" type="button" data-action="modal-close">Cancel</button>
          <button class="btn btn--primary" type="submit">${editing ? 'Save customer' : 'Create customer'}</button>
        </div>
      </form>`;
  }

  async function submitCustomer(form) {
    clearFormError();
    const data = Object.fromEntries(new FormData(form).entries());
    const name = String(data.name || '').trim();
    const email = String(data.email || '').trim();
    if (!name) return formError('Enter the customer name.');
    if (!email) return formError('Enter the customer email.');

    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      if (data.id) {
        await api(`/api/admin/customers/${data.id}`, {
          method: 'PATCH',
          body: { name, email, phone: String(data.phone || '').trim(), status: data.status },
        });
        closeModal();
        toast('Customer updated.');
        await loadCustomers();
      } else {
        const result = await api('/api/admin/customers', {
          method: 'POST',
          body: { name, email, phone: String(data.phone || '').trim() },
        });
        showTempPassword({
          name: result.customer && result.customer.name,
          email: result.customer && result.customer.email,
          password: result.tempPassword,
        });
        await loadCustomers();
      }
    } catch (err) {
      formError(err.message || 'Could not save the customer.');
      button.disabled = false;
    }
  }

  // --------------------------------------------------------------- accounts

  async function loadAccounts() {
    const q = (els.accountSearch.value || '').trim();
    const status = els.accountStatus.value || '';
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (status) params.set('status', status);
    const suffix = params.toString() ? `?${params}` : '';
    const data = await api(`/api/admin/accounts${suffix}`);
    state.accounts = data.accounts || [];
    state.accountCustomers = data.customers || [];
    renderAccounts();
  }

  function accountActionButtons(a) {
    const status = a.status || 'active';
    const actions = [];
    actions.push(`<button type="button" data-action="edit-account" data-id="${a.id}">Edit</button>`);
    actions.push(`<button type="button" data-action="adjust-account" data-id="${a.id}">Adjust</button>`);
    actions.push(`<button type="button" data-action="autofill-account" data-id="${a.id}">Auto-fill</button>`);
    if (status === 'active') {
      actions.push(`<button type="button" data-action="account-status" data-id="${a.id}" data-status="frozen">Freeze</button>`);
    } else if (status === 'frozen') {
      actions.push(`<button type="button" data-action="account-status" data-id="${a.id}" data-status="active">Unfreeze</button>`);
    }
    if (status !== 'closed') {
      actions.push(`<button type="button" class="is-danger" data-action="account-status" data-id="${a.id}" data-status="closed">Close</button>`);
    } else {
      actions.push(`<button type="button" data-action="account-status" data-id="${a.id}" data-status="active">Reopen</button>`);
    }
    return actions;
  }

  function accountRowHtml(a, nested = false) {
    const status = a.status || 'active';
    const actions = accountActionButtons(a);
    return `
      <tr class="${nested ? 'account-child-row' : ''}" data-account-id="${a.id}">
        <td>
          <div class="cell-entity${nested ? ' cell-entity--nested' : ''}">
            <span class="entity-mark${a.type === 'savings' ? ' entity-mark--green' : ''}">${esc(typeLabel(a.type).slice(0, 2).toUpperCase())}</span>
            <span class="cell-entity__main">
              <span class="cell-entity__name">${esc(a.name)} · ${esc(accountNumberLabel(a.accountNumber))}</span>
              <span class="cell-entity__meta">••${esc(a.last4)}${a.meta ? ' · ' + esc(a.meta) : ''}</span>
            </span>
          </div>
        </td>
        <td>${esc(typeLabel(a.type))}</td>
        <td class="money${a.balanceCents < 0 ? ' money--muted' : ''}">${esc(signedUsd(a.balanceCents))}</td>
        <td><span class="pill pill--${status}">${esc(status)}</span></td>
        <td>${esc(shortDate(a.updatedAt))}</td>
        <td><div class="row-actions">${actions.join('')}</div></td>
      </tr>`;
  }

  function renderAccounts() {
    const groups = state.accountCustomers;
    if (!groups.length) {
      els.accountsTable.innerHTML = '<p class="table-empty">No accounts match these filters.</p>';
      return;
    }
    els.accountsTable.innerHTML = `
      <table class="data accounts-grouped">
        <thead>
          <tr>
            <th>Customer / account</th><th>Type</th><th>Balance</th>
            <th>Status</th><th>Updated</th><th>Actions</th>
          </tr>
        </thead>
        <tbody>
          ${groups.map((group) => {
            const expanded = state.expandedCustomers.has(String(group.userId));
            const count = Number(group.accountCount || (group.accounts || []).length || 0);
            return `
              <tr class="account-group-row${expanded ? ' is-open' : ''}" data-action="toggle-account-group" data-user-id="${group.userId}" aria-expanded="${expanded}">
                <td>
                  <div class="cell-entity">
                    <span class="entity-mark entity-mark--group">${esc(initials(group.ownerName))}</span>
                    <span class="cell-entity__main">
                      <span class="cell-entity__name">${esc(group.ownerName || 'Customer')}
                        <span class="group-count">${count} account${count === 1 ? '' : 's'}</span>
                      </span>
                      <span class="cell-entity__meta">${esc(group.ownerEmail || '')}</span>
                    </span>
                    <svg class="icon group-chev${expanded ? ' is-open' : ''}" aria-hidden="true"><use href="#a-list"/></svg>
                  </div>
                </td>
                <td><span class="muted-sm">${expanded ? 'Hide' : 'View'} accounts</span></td>
                <td class="money">${esc(signedUsd(group.totalBalanceCents || 0))}</td>
                <td>—</td>
                <td>—</td>
                <td>—</td>
              </tr>
              ${(group.accounts || []).map((a) => accountRowHtml(a, true)).join('')}`;
          }).join('')}
        </tbody>
      </table>`;
    // Hide collapsed linked accounts without losing the rows.
    els.accountsTable.querySelectorAll('.account-child-row').forEach((row) => {
      const groupRow = row.previousElementSibling;
      let head = row.previousElementSibling;
      while (head && !head.classList.contains('account-group-row')) head = head.previousElementSibling;
      const open = head && head.getAttribute('aria-expanded') === 'true';
      row.hidden = !open;
    });
  }

  async function loadCards() {
    const q = (els.cardSearch.value || '').trim().toLowerCase();
    const data = await api('/api/admin/accounts');
    state.accounts = data.accounts || [];
    const cards = state.accounts.filter((a) => {
      if (a.type !== 'card') return false;
      if (!q) return true;
      const hay = `${a.name} ${a.last4} ${a.accountNumber} ${a.ownerName} ${a.ownerEmail} ${a.cardholderName} ${a.cardBrand}`.toLowerCase();
      return hay.includes(q);
    });
    renderCards(cards);
  }

  function renderCards(cards) {
    if (!cards.length) {
      els.cardsTable.innerHTML = '<p class="table-empty">No cards match this search. Use New card to open one.</p>';
      return;
    }
    els.cardsTable.innerHTML = `
      <table class="data">
        <thead>
          <tr>
            <th>Card</th><th>Cardholder</th><th>Owner</th><th>Expiry</th>
            <th>Limit</th><th>Balance</th><th>Status</th><th>Actions</th>
          </tr>
        </thead>
        <tbody>
          ${cards.map((a) => {
            const status = a.status || 'active';
            const actions = [];
            actions.push(`<button type="button" data-action="edit-account" data-id="${a.id}">Edit</button>`);
            actions.push(`<button type="button" data-action="adjust-account" data-id="${a.id}">Adjust</button>`);
            if (status === 'active') {
              actions.push(`<button type="button" data-action="account-status" data-id="${a.id}" data-status="frozen">Freeze</button>`);
            } else if (status === 'frozen') {
              actions.push(`<button type="button" data-action="account-status" data-id="${a.id}" data-status="active">Unfreeze</button>`);
            }
            if (status !== 'closed') {
              actions.push(`<button type="button" class="is-danger" data-action="account-status" data-id="${a.id}" data-status="closed">Close</button>`);
            }
            return `
              <tr>
                <td>
                  <div class="cell-entity">
                    <span class="entity-mark">${esc((a.cardBrand || 'card').slice(0, 2).toUpperCase())}</span>
                    <span class="cell-entity__main">
                      <span class="cell-entity__name">${esc(a.name)} •••• ${esc(a.last4)}</span>
                      <span class="cell-entity__meta">${esc(cardBrandLabel(a.cardBrand))}</span>
                    </span>
                  </div>
                </td>
                <td>${esc(a.cardholderName || '—')}</td>
                <td>
                  <div class="cell-entity__main">
                    <span class="cell-entity__name">${esc(a.ownerName || '')}</span>
                    <span class="cell-entity__meta">${esc(a.ownerEmail || '')}</span>
                  </div>
                </td>
                <td>${esc(a.cardExpiry || '—')}</td>
                <td class="money">${esc(usd(a.creditLimitCents))}</td>
                <td class="money${a.balanceCents < 0 ? ' money--muted' : ''}">${esc(signedUsd(a.balanceCents))}</td>
                <td><span class="pill pill--${status}">${esc(status)}</span></td>
                <td><div class="row-actions">${actions.join('')}</div></td>
              </tr>`;
          }).join('')}
        </tbody>
      </table>`;
  }

  async function allCustomers() {
    const data = await api('/api/admin/customers');
    return data.customers || [];
  }

  async function allAccounts() {
    const data = await api('/api/admin/accounts');
    return data.accounts || [];
  }

  async function accountForm(account, forcedType = '') {
    const a = account || {};
    const editing = Boolean(a.id);
    const defaultType = a.type || forcedType || 'checking';
    const isCard = defaultType === 'card';
    let customers = [];
    if (!editing) {
      try {
        customers = await allCustomers();
      } catch (err) {
        toast(err.message || 'Could not load customers.', true);
        return;
      }
    }
    const options = customers.map((c) => `<option value="${c.id}">${esc(c.name)} · ${esc(c.email)}</option>`).join('');
    openModal({
      kicker: editing ? 'Account settings' : (isCard ? 'New card' : 'New account'),
      title: editing ? `${a.name} · ${accountNumberLabel(a.accountNumber)}` : (isCard ? 'Open a credit card' : 'Open an account'),
      body: `
        <form class="form" data-form="account" novalidate>
          <input type="hidden" name="id" value="${editing ? a.id : ''}">
          ${editing ? '<p class="fine">Owner: <strong>' + esc(a.ownerName || '') + '</strong> · ' + esc(a.ownerEmail || '') + '</p>' : `
            <label class="field">
              <span>Customer</span>
              <select name="customerId" required>${options || '<option value="">No customers yet</option>'}</select>
            </label>`}
          <label class="field">
            <span>Account name</span>
            <input name="name" value="${esc(a.name || '')}" placeholder="Everyday Checking" autocomplete="off" required>
          </label>
          <div class="form-grid">
            <label class="field">
              <span>Type</span>
              <select name="type">
                ${['checking', 'savings', 'card'].map((type) => `<option value="${type}"${defaultType === type ? ' selected' : ''}>${typeLabel(type)}</option>`).join('')}
              </select>
            </label>
            <label class="field">
              <span>Last four digits</span>
              <input name="last4" value="${esc(a.last4 || '')}" inputmode="numeric" maxlength="4" placeholder="4821" required>
            </label>
          </div>
          <div class="form-grid" data-card-fields${isCard ? '' : ' hidden'}>
            <label class="field">
              <span>Cardholder name</span>
              <input name="cardholderName" value="${esc(a.cardholderName || '')}" placeholder="Name on the card" autocomplete="off" maxlength="80">
            </label>
            <label class="field">
              <span>Brand</span>
              <select name="cardBrand">
                ${['visa', 'mastercard', 'amex', 'discover', 'other'].map((brand) => `<option value="${brand}"${(a.cardBrand || 'visa') === brand ? ' selected' : ''}>${cardBrandLabel(brand)}</option>`).join('')}
              </select>
            </label>
          </div>
          <label class="field" data-card-fields${isCard ? '' : ' hidden'}>
            <span>Expiry (MM/YY)</span>
            <input name="cardExpiry" value="${esc(a.cardExpiry || '')}" placeholder="08/29" maxlength="5" autocomplete="off">
          </label>
          ${editing ? '' : `
            <label class="field">
              <span>Starting amount</span>
              <div class="money-input"><span>$</span><input name="openingBalance" inputmode="decimal" placeholder="0.00"></div>
            </label>
            <label class="field">
              <span>Transaction description</span>
              <input name="openingDescription" value="Initial deposit" maxlength="80" autocomplete="off">
            </label>
            <p class="fine">A negative starting amount is allowed for credit card accounts. The description appears exactly as written on the customer's statement.</p>`}
          <div class="form-grid">
            <label class="field">
              <span>Credit limit</span>
              <div class="money-input"><span>$</span><input name="creditLimit" value="${a.creditLimitCents ? centsToInput(a.creditLimitCents) : ''}" inputmode="decimal" placeholder="0.00"></div>
            </label>
            ${editing ? `
              <label class="field">
                <span>Status</span>
                <select name="status">
                  ${['active', 'frozen', 'closed'].map((status) => `<option value="${status}"${a.status === status ? ' selected' : ''}>${status.charAt(0).toUpperCase() + status.slice(1)}</option>`).join('')}
                </select>
              </label>` : '<label class="field"><span>Status</span><input value="Active" disabled></label>'}
          </div>
          <label class="field">
            <span>Footnote</span>
            <input name="meta" value="${esc(a.meta || '')}" placeholder="Shown under the account name">
          </label>
          <p class="form-error" role="alert" hidden></p>
          <div class="form-actions">
            <button class="btn btn--ghost" type="button" data-action="modal-close">Cancel</button>
            <button class="btn btn--primary" type="submit">${editing ? 'Save account' : 'Create account'}</button>
          </div>
        </form>`,
    });
    const typeField = els.modalBody.querySelector('[name="type"]');
    const cardFields = els.modalBody.querySelectorAll('[data-card-fields]');
    const syncCardFields = () => {
      cardFields.forEach((field) => { field.hidden = typeField.value !== 'card'; });
    };
    typeField.addEventListener('change', syncCardFields);
    syncCardFields();
  }

  async function submitAccount(form) {
    clearFormError();
    const data = Object.fromEntries(new FormData(form).entries());
    const name = String(data.name || '').trim();
    const last4 = String(data.last4 || '').replace(/\D/g, '');
    if (!name) return formError('Enter an account name.');
    if (last4.length !== 4) return formError('Enter exactly four digits for the account number.');
    if (!data.id && !data.customerId) return formError('Choose a customer.');
    const isCard = data.type === 'card';
    if (isCard && !String(data.cardholderName || '').trim()) {
      return formError('Enter the cardholder name.');
    }
    const expiry = String(data.cardExpiry || '').trim();
    if (isCard && expiry && !/^(0[1-9]|1[0-2])\/\d{2}$/.test(expiry)) {
      return formError('Enter the expiry as MM/YY.');
    }
    const limit = dollarsToCents(data.creditLimit || '0');
    if (limit === null || limit < 0) return formError('Enter a valid credit limit.');
    const opening = data.id ? 0 : dollarsToCents(data.openingBalance || '0');
    if (!data.id && opening === null) return formError('Enter a valid starting amount.');
    const openingDescription = data.id ? '' : String(data.openingDescription || '').trim();

    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      if (data.id) {
        await api(`/api/admin/accounts/${data.id}`, {
          method: 'PATCH',
          body: {
            name,
            type: data.type,
            last4,
            creditLimitCents: limit,
            meta: String(data.meta || '').trim(),
            status: data.status,
            cardholderName: String(data.cardholderName || '').trim(),
            cardBrand: data.cardBrand,
            cardExpiry: expiry,
          },
        });
        closeModal();
        toast(isCard ? 'Card updated.' : 'Account updated.');
      } else {
        await api('/api/admin/accounts', {
          method: 'POST',
          body: {
            customerId: Number(data.customerId),
            name,
            type: data.type,
            last4,
            openingBalanceCents: opening,
            openingDescription: openingDescription || 'Initial deposit',
            creditLimitCents: limit,
            meta: String(data.meta || '').trim(),
            cardholderName: String(data.cardholderName || '').trim(),
            cardBrand: data.cardBrand,
            cardExpiry: expiry,
          },
        });
        closeModal();
        toast(isCard ? 'Card opened.' : 'Account opened.');
      }
      if (state.view === 'cards') await loadCards();
      else await loadAccounts();
      if (state.view === 'overview') await loadOverview();
    } catch (err) {
      formError(err.message || 'Could not save the account.');
      button.disabled = false;
    }
  }

  function autoFillForm(account) {
    openModal({
      kicker: 'Auto-fill history',
      title: `${account.name} ••${account.last4}`,
      body: `
        <form class="form" data-form="autofill" novalidate>
          <input type="hidden" name="id" value="${account.id}">
          <p class="fine">Populate realistic backdated transactions rounded across the period you choose, plus cards, savings accounts and active investment plans where applicable.</p>
          <label class="field">
            <span>Date range</span>
            <select name="years" required>
              <option value="1">Last year</option>
              <option value="3">Last 3 years</option>
              <option value="5">Last 5 years</option>
              <option value="10">Last 10 years</option>
            </select>
          </label>
          <p class="form-error" role="alert" hidden></p>
          <div class="form-actions">
            <button class="btn btn--ghost" type="button" data-action="modal-close">Cancel</button>
            <button class="btn btn--primary" type="submit">Auto-fill account</button>
          </div>
        </form>`,
    });
  }

  async function submitAutoFill(form) {
    clearFormError();
    const data = Object.fromEntries(new FormData(form).entries());
    const years = Number(data.years);
    if (![1, 3, 5, 10].includes(years)) {
      formError('Choose a date range of 1, 3, 5 or 10 years.');
      return;
    }
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const result = await api(`/api/admin/accounts/${data.id}/auto-fill`, {
        method: 'POST',
        body: { years },
      });
      closeModal();
      toast(`Auto-filled ${result.transactionsCreated || 0} transactions${result.cardsCreated ? `, ${result.cardsCreated} card(s)` : ''}${result.accountsCreated ? `, ${result.accountsCreated} account(s)` : ''}${result.plansCreated ? `, ${result.plansCreated} active plan(s)` : ''}.`);
      await loadAccounts();
      if (state.view === 'overview') await loadOverview();
    } catch (err) {
      formError(err.message || 'Could not auto-fill this account.');
      button.disabled = false;
    }
  }

  function adjustForm(account) {
    openModal({
      kicker: 'Ledger adjustment',
      title: `${account.name} ••${account.last4}`,
      body: `
        <form class="form" data-form="adjust" novalidate>
          <input type="hidden" name="id" value="${account.id}">
          <p class="fine">Current balance: <strong>${esc(signedUsd(account.balanceCents))}</strong>. Adjustments create a ledger entry.</p>
          <label class="field">
            <span>Amount</span>
            <div class="money-input"><span>$</span><input name="amount" inputmode="decimal" placeholder="0.00" required></div>
          </label>
          <p class="fine">Use a minus sign to take money out, like <strong>-25.00</strong>.</p>
          <label class="field">
            <span>Reason</span>
            <input name="reason" placeholder="Fee reversal, opening adjustment…" maxlength="100" required>
          </label>
          <p class="form-error" role="alert" hidden></p>
          <div class="form-actions">
            <button class="btn btn--ghost" type="button" data-action="modal-close">Cancel</button>
            <button class="btn btn--primary" type="submit">Apply adjustment</button>
          </div>
        </form>`,
    });
  }

  async function submitAdjust(form) {
    clearFormError();
    const data = Object.fromEntries(new FormData(form).entries());
    const amount = dollarsToCents(data.amount);
    if (amount === null || amount === 0) return formError('Enter an amount other than zero.');
    const reason = String(data.reason || '').trim();
    if (!reason) return formError('Add a short reason for the audit log.');

    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api(`/api/admin/accounts/${data.id}/adjust`, {
        method: 'POST',
        body: { amountCents: amount, reason },
      });
      closeModal();
      toast('Balance adjusted.');
      await loadAccounts();
    } catch (err) {
      formError(err.message || 'Could not adjust the balance.');
      button.disabled = false;
    }
  }

  async function changeAccountStatus(account, status) {
    const labels = { active: 'Reactivate', frozen: 'Freeze', closed: 'Close' };
    const messages = {
      active: `Reactivate <strong>${esc(account.name)} ••${esc(account.last4)}</strong>? The customer can use it again immediately.`,
      frozen: `Freeze <strong>${esc(account.name)} ••${esc(account.last4)}</strong>? Transfers and payments will be blocked while it is frozen.`,
      closed: `Close <strong>${esc(account.name)} ••${esc(account.last4)}</strong>? Closed accounts disappear from the customer app.`,
    };
    confirmDialog({
      kicker: 'Account status',
      title: `${labels[status]} this account?`,
      message: messages[status],
      confirmLabel: labels[status],
      danger: status !== 'active',
      onConfirm: async () => {
        await api(`/api/admin/accounts/${account.id}/status`, {
          method: 'POST',
          body: { status },
        });
        toast(`Account ${status === 'active' ? 'reactivated' : status}.`);
        await loadAccounts();
        if (state.view === 'overview') await loadOverview();
      },
    });
  }

  // ----------------------------------------------------------- transactions

  async function loadTransactions() {
    const q = (els.txnSearch.value || '').trim();
    const status = els.txnStatus.value || '';
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (status) params.set('status', status);
    const suffix = params.toString() ? `?${params}` : '';
    const data = await api(`/api/admin/transactions${suffix}`);
    state.transactions = data.transactions || [];
    renderTransactions();
  }

  function renderTransactions() {
    const rows = state.transactions;
    if (!rows.length) {
      els.txnsTable.innerHTML = '<p class="table-empty">No transactions match these filters.</p>';
      return;
    }
    els.txnsTable.innerHTML = `
      <table class="data">
        <thead>
          <tr>
            <th>Description</th><th>Account</th><th>Amount</th><th>Status</th>
            <th>When</th><th>Reference</th><th>Actions</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map((t) => `
            <tr>
              <td>
                <div class="cell-entity__main">
                  <span class="cell-entity__name">${esc(t.description)}</span>
                  <span class="cell-entity__meta">${t.counterparty ? esc(`${t.amountCents > 0 ? 'From' : 'To'} ${t.counterparty}`) + ' · ' : ''}${esc(t.category || 'General')}</span>
                </div>
              </td>
              <td>
                <div class="cell-entity__main">
                  <span class="cell-entity__name">${esc(t.accountName || '')} ••${esc(t.accountLast4 || '')}</span>
                  <span class="cell-entity__meta">${esc(t.ownerName || '')}</span>
                </div>
              </td>
              <td class="money${t.amountCents > 0 ? ' money--credit' : ''}">${esc(signedUsd(t.amountCents))}</td>
              <td><span class="pill pill--${t.status === 'pending' ? 'pending' : 'completed'}">${esc(t.status)}</span></td>
              <td>${esc(dateTime(t.occurredAt))}</td>
              <td><span class="fine">${esc(t.reference || '—')}</span></td>
              <td>
                <div class="row-actions">
                  <button type="button" data-action="edit-txn" data-id="${t.id}">Edit</button>
                  <button type="button" class="is-danger" data-action="delete-txn" data-id="${t.id}">Delete</button>
                </div>
              </td>
            </tr>`).join('')}
        </tbody>
      </table>`;
  }

  async function transactionForm(txn) {
    const t = txn || {};
    const editing = Boolean(t.id);
    let accounts = [];
    try {
      accounts = await allAccounts();
    } catch (err) {
      toast(err.message || 'Could not load accounts.', true);
      return;
    }
    if (!accounts.length) {
      toast('Open an account before adding a transaction.', true);
      return;
    }
    const options = accounts.map((a) => `
      <option value="${a.id}"${a.id === t.accountId ? ' selected' : ''}>${esc(a.ownerName || '')} · ${esc(a.name)} ••${esc(a.last4)}</option>`).join('');
    openModal({
      kicker: editing ? 'Edit transaction' : 'New transaction',
      title: editing ? t.description : 'Post a transaction',
      body: `
        <form class="form" data-form="transaction" novalidate>
          <input type="hidden" name="id" value="${editing ? t.id : ''}">
          <label class="field">
            <span>Account</span>
            <select name="accountId" required>${options}</select>
          </label>
          <label class="field">
            <span>Description</span>
            <input name="description" value="${esc(t.description || '')}" placeholder="Corner Coffee" autocomplete="off" required>
          </label>
          <div class="form-grid">
            <label class="field">
              <span>Category</span>
              <input name="category" value="${esc(t.category || 'General')}" placeholder="Dining" autocomplete="off">
            </label>
            <label class="field">
              <span>Status</span>
              <select name="status">
                <option value="completed"${t.status !== 'pending' ? ' selected' : ''}>Completed</option>
                <option value="pending"${t.status === 'pending' ? ' selected' : ''}>Pending</option>
              </select>
            </label>
          </div>
          <label class="field">
            <span>Amount</span>
            <div class="money-input"><span>$</span><input name="amount" value="${editing ? centsToInput(t.amountCents) : ''}" inputmode="decimal" placeholder="-24.30" required></div>
          </label>
          <label class="field">
            <span data-party-label>Sender or recipient name</span>
            <input name="counterparty" value="${esc(t.counterparty || '')}" placeholder="Name on this transaction" autocomplete="off" maxlength="80">
          </label>
          <p class="fine" data-party-hint>For money coming in, enter the sender. For money going out, enter the recipient. The customer sees this name on the transaction.</p>
          <p class="fine">A minus sign takes money out. Posting a transaction updates the account balance.</p>
          <label class="field">
            <span>Date and time</span>
            <input name="occurredAt" type="datetime-local" value="${esc(toLocalInput(t.occurredAt))}" required>
          </label>
          <p class="form-error" role="alert" hidden></p>
          <div class="form-actions">
            <button class="btn btn--ghost" type="button" data-action="modal-close">Cancel</button>
            <button class="btn btn--primary" type="submit">${editing ? 'Save transaction' : 'Post transaction'}</button>
          </div>
        </form>`,
    });
    const amountField = els.modalBody.querySelector('[name="amount"]');
    const partyLabel = els.modalBody.querySelector('[data-party-label]');
    const partyHint = els.modalBody.querySelector('[data-party-hint]');
    const syncPartyLabel = () => {
      const value = dollarsToCents(amountField.value);
      const credit = value === null ? Number(t.amountCents || 0) > 0 : value > 0;
      partyLabel.textContent = value === null
        ? 'Sender or recipient name'
        : (credit ? 'Sender name' : 'Recipient name');
      partyHint.textContent = value === null
        ? 'For money coming in, enter the sender. For money going out, enter the recipient.'
        : (credit
          ? 'This name appears as “From …” on the customer’s transaction.'
          : 'This name appears as “To …” on the customer’s transaction.');
    };
    amountField.addEventListener('input', syncPartyLabel);
    syncPartyLabel();
  }

  async function submitTransaction(form) {
    clearFormError();
    const data = Object.fromEntries(new FormData(form).entries());
    const description = String(data.description || '').trim();
    if (!description) return formError('Add a description.');
    const amount = dollarsToCents(data.amount);
    if (amount === null || amount === 0) return formError('Enter an amount other than zero.');
    const when = data.occurredAt ? new Date(data.occurredAt) : new Date();
    if (Number.isNaN(when.getTime())) return formError('Choose a valid date and time.');

    const body = {
      accountId: Number(data.accountId),
      description,
      category: String(data.category || '').trim() || 'General',
      amountCents: amount,
      status: data.status,
      occurredAt: when.toISOString(),
      counterparty: String(data.counterparty || '').trim(),
    };

    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      if (data.id) {
        await api(`/api/admin/transactions/${data.id}`, { method: 'PATCH', body });
        toast('Transaction updated.');
      } else {
        await api('/api/admin/transactions', { method: 'POST', body });
        toast('Transaction posted.');
      }
      closeModal();
      await loadTransactions();
    } catch (err) {
      formError(err.message || 'Could not save the transaction.');
      button.disabled = false;
    }
  }

  function deleteTransaction(txn) {
    confirmDialog({
      kicker: 'Delete transaction',
      title: 'Remove this transaction?',
      message: `<strong>${esc(txn.description)}</strong> (${esc(signedUsd(txn.amountCents))}) will be deleted and the account balance will be reversed.`,
      confirmLabel: 'Delete',
      danger: true,
      onConfirm: async () => {
        await api(`/api/admin/transactions/${txn.id}`, { method: 'DELETE' });
        toast('Transaction deleted.');
        await loadTransactions();
      },
    });
  }

  // --------------------------------------------------------------- deposits

  async function loadDeposits() {
    const data = await api('/api/admin/deposits');
    state.deposits = data.deposits || [];
    renderDeposits();
  }

  function renderDeposits() {
    const rows = state.deposits;
    if (!rows.length) {
      els.depositList.innerHTML = '<p class="table-empty">No deposits submitted yet.</p>';
      return;
    }
    els.depositList.innerHTML = `
      <table class="data">
        <thead>
          <tr><th>Customer</th><th>Account</th><th>Amount</th><th>Check</th><th>Status</th><th>Submitted</th><th>Actions</th></tr>
        </thead>
        <tbody>
          ${rows.map((d) => `
            <tr>
              <td>
                <div class="cell-entity">
                  <span class="entity-mark">${esc(initials(d.ownerName))}</span>
                  <span class="cell-entity__main">
                    <span class="cell-entity__name">${esc(d.ownerName)}</span>
                    <span class="cell-entity__meta">${esc(d.ownerEmail || '')}</span>
                  </span>
                </div>
              </td>
              <td>${esc(d.accountName || '')} ••${esc(d.accountLast4 || '')}</td>
              <td class="money">${esc(usd(d.amountCents))}</td>
              <td>${esc(d.checkNumber || '—')}</td>
              <td><span class="pill pill--${d.status === 'approved' ? 'active' : d.status === 'rejected' ? 'suspended' : 'pending'}">${esc(d.status)}</span></td>
              <td>${esc(dateTime(d.createdAt))}</td>
              <td>
                <div class="row-actions">
                  ${d.status === 'pending' ? `
                    <button type="button" data-action="deposit-review" data-id="${d.id}" data-status="approved">Approve</button>
                    <button type="button" class="is-danger" data-action="deposit-review" data-id="${d.id}" data-status="rejected">Reject</button>` : '—'}
                </div>
              </td>
            </tr>`).join('')}
        </tbody>
      </table>`;
  }

  function reviewDeposit(deposit, status) {
    if (status !== 'approved') {
      confirmDialog({
        kicker: 'Deposit review',
        title: `Reject ${usd(deposit.amountCents)}?`,
        message: 'The customer is notified that the deposit was not accepted. No money is posted.',
        confirmLabel: 'Reject deposit',
        danger: true,
        onConfirm: async () => {
          await api(`/api/admin/deposits/${deposit.id}/review`, { method: 'POST', body: { status } });
          toast('Deposit rejected.');
          await loadDeposits();
        },
      });
      return;
    }
    openModal({
      kicker: 'Deposit review',
      title: `Approve ${usd(deposit.amountCents)}?`,
      body: `
        <form class="form" data-form="deposit-review" novalidate>
          <input type="hidden" name="id" value="${deposit.id}">
          <p class="fine">This posts ${esc(usd(deposit.amountCents))} to ${esc(deposit.accountName)} ••${esc(deposit.accountLast4)} and creates a ledger transaction.</p>
          <label class="field">
            <span>Sender name</span>
            <input name="senderName" value="${esc(deposit.senderName || '')}" placeholder="Who sent this deposit?" autocomplete="off" maxlength="80">
          </label>
          <p class="fine">Optional. The customer sees this as “From …”. Blank posts “Mobile deposit approved”.</p>
          <p class="form-error" role="alert" hidden></p>
          <div class="form-actions">
            <button class="btn btn--ghost" type="button" data-action="modal-close">Cancel</button>
            <button class="btn btn--primary" type="submit">Approve deposit</button>
          </div>
        </form>`,
    });
  }

  async function submitDepositReview(form) {
    clearFormError();
    const data = Object.fromEntries(new FormData(form).entries());
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api(`/api/admin/deposits/${data.id}/review`, {
        method: 'POST',
        body: { status: 'approved', senderName: String(data.senderName || '').trim() },
      });
      closeModal();
      toast('Deposit approved and posted.');
      await loadDeposits();
      if (state.view === 'overview') await loadOverview();
    } catch (err) {
      formError(err.message || 'Could not approve the deposit.');
      button.disabled = false;
    }
  }

  // ----------------------------------------------------------------- wires

  async function loadWires() {
    const data = await api('/api/admin/wires');
    state.wires = data.wires || [];
    renderWires();
  }

  function renderWires() {
    const rows = state.wires;
    if (!rows.length) {
      els.wireList.innerHTML = '<p class="table-empty">No wire transfers yet.</p>';
      return;
    }
    els.wireList.innerHTML = `
      <table class="data">
        <thead>
          <tr><th>Customer</th><th>From</th><th>Recipient</th><th>Bank</th><th>Amount</th><th>Status</th><th>Submitted</th><th>Actions</th></tr>
        </thead>
        <tbody>
          ${rows.map((w) => `
            <tr>
              <td>
                <div class="cell-entity">
                  <span class="entity-mark">${esc(initials(w.ownerName))}</span>
                  <span class="cell-entity__main">
                    <span class="cell-entity__name">${esc(w.ownerName)}</span>
                    <span class="cell-entity__meta">${esc(w.ownerEmail || '')}</span>
                  </span>
                </div>
              </td>
              <td>${esc(w.accountName || '')} ••${esc(w.accountLast4 || '')}</td>
              <td>
                ${esc(w.recipientName)}
                <div class="cell-entity__meta">${esc((w.accountType || 'checking').charAt(0).toUpperCase() + (w.accountType || 'checking').slice(1))}${w.purpose ? ` · ${esc(w.purpose)}` : ''}</div>
                ${w.recipientAddress ? `<div class="cell-entity__meta">${esc(w.recipientAddress)}</div>` : ''}
              </td>
              <td>
                ${esc(w.bankName)}
                <div class="cell-entity__meta">Routing ${esc(w.routingNumber)} · ••${esc(w.accountLast4)}${w.swiftCode ? ` · SWIFT ${esc(w.swiftCode)}` : ''}</div>
              </td>
              <td class="money">${esc(usd(w.amountCents))}</td>
              <td><span class="pill pill--${w.status === 'sent' ? 'active' : w.status === 'declined' || w.status === 'cancelled' ? 'suspended' : 'pending'}">${esc(w.status)}</span></td>
              <td>${esc(dateTime(w.createdAt))}</td>
              <td>
                <div class="row-actions">
                  ${w.status === 'pending' ? `
                    <button type="button" data-action="wire-decide" data-id="${w.id}" data-decision="approve">Approve</button>
                    <button type="button" class="is-danger" data-action="wire-decide" data-id="${w.id}" data-decision="decline">Decline</button>` : '—'}
                </div>
              </td>
            </tr>`).join('')}
        </tbody>
      </table>`;
  }

  function decideWire(wire, decision) {
    if (decision !== 'approve') {
      confirmDialog({
        kicker: 'Wire review',
        title: `Decline ${usd(wire.amountCents)}?`,
        message: 'The customer is notified that the wire was not sent. No money moves.',
        confirmLabel: 'Decline wire',
        danger: true,
        onConfirm: async () => {
          await api(`/api/admin/wires/${wire.id}`, { method: 'POST', body: { action: 'decline' } });
          toast('Wire declined.');
          await loadWires();
        },
      });
      return;
    }
    openModal({
      kicker: 'Wire review',
      title: `Send ${usd(wire.amountCents)}?`,
      body: `
        <div class="confirm-copy">
          <p><strong>${esc(wire.recipientName)}</strong> · ${esc(wire.bankName)}</p>
          <p>Routing ${esc(wire.routingNumber)} · account ••${esc(wire.accountLast4)}</p>
          <p>From ${esc(wire.accountName || '')} ••${esc(wire.accountLast4)}${wire.memo ? ` · ${esc(wire.memo)}` : ''}</p>
        </div>
        <form class="form" data-form="wire-decide" novalidate style="margin-top:14px">
          <input type="hidden" name="id" value="${wire.id}">
          <p class="fine">Approving debits ${esc(usd(wire.amountCents))} from the customer's account and posts a completed transaction. Money leaves only at this step.</p>
          <p class="form-error" role="alert" hidden></p>
          <div class="form-actions">
            <button class="btn btn--ghost" type="button" data-action="modal-close">Cancel</button>
            <button class="btn btn--primary" type="submit">Send wire</button>
          </div>
        </form>`,
    });
  }

  async function submitWireDecision(form) {
    clearFormError();
    const data = Object.fromEntries(new FormData(form).entries());
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api(`/api/admin/wires/${data.id}`, { method: 'POST', body: { action: 'approve' } });
      closeModal();
      toast('Wire sent and posted.');
      await loadWires();
      if (state.view === 'overview') await loadOverview();
    } catch (err) {
      formError(err.message || 'Could not send the wire.');
      button.disabled = false;
    }
  }

  // ------------------------------------------------------- payment requests

  const MONEY_REQUEST_LABELS = {
    transfer: 'Between accounts',
    payment: 'Bill payment',
    send: 'Customer transfer',
    external: 'Linked account',
    loan_repay: 'Loan payment',
    scheduled: 'Scheduled payment',
    rewards: 'Rewards',
  };

  function moneyRequestLabel(kind) {
    return MONEY_REQUEST_LABELS[kind] || kind;
  }

  function moneyRequestDetail(r) {
    if (r.kind === 'transfer') {
      return `${r.toAccountName || 'Account'} ••${r.toAccountLast4 || ''}`;
    }
    if (r.kind === 'send') {
      return `${r.recipientName || 'Customer'}${r.recipientEmail ? ` · ${r.recipientEmail}` : ''}`;
    }
    if (r.kind === 'external') {
      return `${r.externalBankName || 'Linked bank'} ••${r.externalAccountLast4 || ''}`;
    }
    if (r.kind === 'rewards') {
      return `${Number(r.points || 0).toLocaleString('en-US')} points`;
    }
    if (r.kind === 'loan_repay') {
      return `Loan #${r.loanId}${r.loanBalanceCents != null ? ` · balance ${usd(r.loanBalanceCents)}` : ''}`;
    }
    return r.counterparty || '—';
  }

  async function loadMoneyRequests() {
    const data = await api('/api/admin/money-requests');
    state.moneyRequests = data.moneyRequests || [];
    renderMoneyRequests();
  }

  function renderMoneyRequests() {
    const rows = state.moneyRequests;
    if (!rows.length) {
      els.moneyRequestList.innerHTML = '<p class="table-empty">No payment requests yet.</p>';
      return;
    }
    els.moneyRequestList.innerHTML = `
      <table class="data">
        <thead>
          <tr><th>Customer</th><th>Type</th><th>From</th><th>Details</th><th>Amount</th><th>Status</th><th>Submitted</th><th>Actions</th></tr>
        </thead>
        <tbody>
          ${rows.map((r) => `
            <tr>
              <td>
                <div class="cell-entity">
                  <span class="entity-mark">${esc(initials(r.ownerName))}</span>
                  <span class="cell-entity__main">
                    <span class="cell-entity__name">${esc(r.ownerName)}</span>
                    <span class="cell-entity__meta">${esc(r.ownerEmail || '')}</span>
                  </span>
                </div>
              </td>
              <td>${esc(moneyRequestLabel(r.kind))}</td>
              <td>${esc(r.accountName || '—')}${r.accountLast4 ? ` ••${esc(r.accountLast4)}` : ''}</td>
              <td>
                <div class="cell-entity__main">
                  <span class="cell-entity__name">${esc(moneyRequestDetail(r))}</span>
                  <span class="cell-entity__meta">${esc(r.description || r.category || '')}${r.note ? ` · ${esc(r.note)}` : ''}</span>
                </div>
              </td>
              <td class="money">${esc(usd(r.amountCents))}</td>
              <td><span class="pill pill--${r.status === 'completed' ? 'active' : r.status === 'declined' || r.status === 'cancelled' ? 'suspended' : 'pending'}">${esc(r.status)}</span></td>
              <td>${esc(dateTime(r.createdAt))}</td>
              <td>
                <div class="row-actions">
                  ${r.status === 'pending' ? `
                    <button type="button" data-action="money-request-decide" data-id="${r.id}" data-decision="approve">Approve</button>
                    <button type="button" class="is-danger" data-action="money-request-decide" data-id="${r.id}" data-decision="decline">Decline</button>` : '—'}
                </div>
              </td>
            </tr>`).join('')}
        </tbody>
      </table>`;
  }

  function decideMoneyRequest(request, decision) {
    if (decision !== 'approve') {
      confirmDialog({
        kicker: 'Payment request',
        title: `Decline ${usd(request.amountCents)}?`,
        message: 'The customer is notified that the request could not be completed. The hold is released and no money moves.',
        confirmLabel: 'Decline request',
        danger: true,
        onConfirm: async () => {
          await api(`/api/admin/money-requests/${request.id}`, { method: 'POST', body: { action: 'decline' } });
          toast('Payment request declined.');
          await loadMoneyRequests();
        },
      });
      return;
    }
    openModal({
      kicker: 'Payment request',
      title: `Approve ${usd(request.amountCents)}?`,
      body: `
        <div class="confirm-copy">
          <p><strong>${esc(request.ownerName || 'Customer')}</strong> · ${esc(request.ownerEmail || '')}</p>
          <p>${esc(moneyRequestLabel(request.kind))} · ${esc(moneyRequestDetail(request))}</p>
          <p>From ${esc(request.accountName || 'account')}${request.accountLast4 ? ` ••${esc(request.accountLast4)}` : ''}${request.note ? ` · ${esc(request.note)}` : ''}</p>
        </div>
        <form class="form" data-form="money-request-decide" novalidate style="margin-top:14px">
          <input type="hidden" name="id" value="${request.id}">
          <p class="fine">Approving completes the hold and posts the transaction. The customer sees it as completed.</p>
          <p class="form-error" role="alert" hidden></p>
          <div class="form-actions">
            <button class="btn btn--ghost" type="button" data-action="modal-close">Cancel</button>
            <button class="btn btn--primary" type="submit">Approve request</button>
          </div>
        </form>`,
    });
  }

  async function submitMoneyRequestDecision(form) {
    clearFormError();
    const data = Object.fromEntries(new FormData(form).entries());
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api(`/api/admin/money-requests/${data.id}`, { method: 'POST', body: { action: 'approve' } });
      closeModal();
      toast('Payment request completed.');
      await loadMoneyRequests();
      if (state.view === 'overview') await loadOverview();
    } catch (err) {
      formError(err.message || 'Could not complete the request.');
      button.disabled = false;
    }
  }

  // -------------------------------------------------------- card requests

  async function loadCardRequests() {
    const data = await api('/api/admin/card-requests');
    state.cardRequests = data.cardRequests || [];
    renderCardRequests();
  }

  function renderCardRequests() {
    const rows = state.cardRequests;
    if (!rows.length) {
      els.cardRequestList.innerHTML = '<p class="table-empty">No card requests yet.</p>';
      return;
    }
    els.cardRequestList.innerHTML = `
      <table class="data">
        <thead>
          <tr><th>Customer</th><th>Cardholder</th><th>Brand</th><th>Card</th><th>Status</th><th>Requested</th><th>Actions</th></tr>
        </thead>
        <tbody>
          ${rows.map((r) => `
            <tr>
              <td>
                <div class="cell-entity">
                  <span class="entity-mark">${esc(initials(r.ownerName))}</span>
                  <span class="cell-entity__main">
                    <span class="cell-entity__name">${esc(r.ownerName)}</span>
                    <span class="cell-entity__meta">${esc(r.ownerEmail || '')}</span>
                  </span>
                </div>
              </td>
              <td>${esc(r.cardholderName)}</td>
              <td>${esc(brandLabel(r.brand))}</td>
              <td>${r.accountLast4 ? `••${esc(r.accountLast4)}` : '—'}</td>
              <td><span class="pill pill--${r.status === 'approved' ? 'active' : r.status === 'declined' || r.status === 'cancelled' ? 'suspended' : 'pending'}">${esc(r.status)}</span></td>
              <td>${esc(dateTime(r.createdAt))}</td>
              <td>
                <div class="row-actions">
                  ${r.status === 'pending' ? `
                    <button type="button" data-action="card-request-decide" data-id="${r.id}" data-decision="approve">Approve</button>
                    <button type="button" class="is-danger" data-action="card-request-decide" data-id="${r.id}" data-decision="decline">Decline</button>` : '—'}
                </div>
              </td>
            </tr>`).join('')}
        </tbody>
      </table>`;
  }

  function decideCardRequest(request, decision) {
    if (decision !== 'approve') {
      confirmDialog({
        kicker: 'Card request',
        title: `Decline the ${brandLabel(request.brand)} card?`,
        message: `${request.ownerName || 'The customer'} is notified that the request was not approved.`,
        confirmLabel: 'Decline request',
        danger: true,
        onConfirm: async () => {
          await api(`/api/admin/card-requests/${request.id}`, { method: 'POST', body: { action: 'decline' } });
          toast('Card request declined.');
          await loadCardRequests();
        },
      });
      return;
    }
    openModal({
      kicker: 'Card request',
      title: `Open a ${brandLabel(request.brand)} card`,
      body: `
        <div class="confirm-copy">
          <p><strong>${esc(request.cardholderName)}</strong> · ${esc(request.ownerEmail || '')}</p>
        </div>
        <form class="form" data-form="card-request-decide" novalidate style="margin-top:14px">
          <input type="hidden" name="id" value="${request.id}">
          <label class="field">
            <span>Credit limit</span>
            <div class="money-input">
              <span aria-hidden="true">$</span>
              <input name="creditLimit" inputmode="decimal" placeholder="0.00" aria-label="Credit limit" value="0.00">
            </div>
          </label>
          <p class="fine">Approving opens a card account for the customer with this limit. Only the cardholder name, brand, expiry and last four digits are stored.</p>
          <p class="form-error" role="alert" hidden></p>
          <div class="form-actions">
            <button class="btn btn--ghost" type="button" data-action="modal-close">Cancel</button>
            <button class="btn btn--primary" type="submit">Approve card</button>
          </div>
        </form>`,
    });
  }

  async function submitCardRequestDecision(form) {
    clearFormError();
    const data = Object.fromEntries(new FormData(form).entries());
    const limit = Math.round(Number(String(data.creditLimit || '0').replace(/[^0-9.]/g, '')) * 100) || 0;
    if (limit < 0) {
      formError('Enter a credit limit of zero or more.');
      return;
    }
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api(`/api/admin/card-requests/${data.id}`, {
        method: 'POST',
        body: { action: 'approve', creditLimitCents: limit },
      });
      closeModal();
      toast('Card opened for the customer.');
      await loadCardRequests();
      if (state.view === 'overview') await loadOverview();
    } catch (err) {
      formError(err.message || 'Could not open the card.');
      button.disabled = false;
    }
  }

  // ------------------------------------------------------------- investments

  const PLAN_ACCENTS = [
    { value: 'emerald', label: 'Emerald' },
    { value: 'navy', label: 'Navy' },
    { value: 'blue', label: 'Blue' },
    { value: 'violet', label: 'Violet' },
    { value: 'amber', label: 'Amber' },
    { value: 'slate', label: 'Slate' },
  ];

  const PLAN_ICONS = [
    { value: 'trend', label: 'Trend' },
    { value: 'building', label: 'Building' },
    { value: 'chart', label: 'Chart' },
    { value: 'coins', label: 'Coins' },
    { value: 'pie', label: 'Pie' },
    { value: 'sparkle', label: 'Sparkle' },
  ];

  function investmentPill(status) {
    if (status === 'active' || status === 'matured' || status === 'completed') return 'active';
    if (status === 'declined' || status === 'cancelled') return 'suspended';
    return 'pending';
  }

  function findInvestment(id) {
    return state.investments.find((item) => String(item.id) === String(id)) || null;
  }

  function findInvestmentTransfer(id) {
    return state.investmentTransfers.find((item) => String(item.id) === String(id)) || null;
  }

  function findInvestmentPlan(id) {
    return state.investmentPlans.find((item) => String(item.id) === String(id)) || null;
  }

  async function loadInvestments() {
    const data = await api('/api/admin/investments');
    state.investments = data.investments || [];
    renderInvestments();
  }

  function renderInvestments() {
    const rows = state.investments;
    if (!rows.length) {
      els.investmentList.innerHTML = '<p class="table-empty">No investment requests yet.</p>';
      return;
    }
    els.investmentList.innerHTML = `
      <table class="data">
        <thead>
          <tr><th>Customer</th><th>Plan</th><th>Invest</th><th>Payout</th><th>Term</th><th>Status</th><th>Timeline</th><th>Actions</th></tr>
        </thead>
        <tbody>
          ${rows.map((item) => {
            const canRelease = item.status === 'active' && item.maturesAt
              && Date.parse(item.maturesAt) <= Date.now();
            let timeline = `<div>Submitted ${esc(dateTime(item.createdAt))}</div>`;
            if (item.status === 'active') {
              timeline = `${item.startedAt ? `<div>Started ${esc(dateTime(item.startedAt))}</div>` : ''}
                <div class="cell-entity__meta">Matures ${esc(dateTime(item.maturesAt))}</div>`;
            } else if (item.status === 'matured') {
              timeline = `${item.startedAt ? `<div>Started ${esc(dateTime(item.startedAt))}</div>` : ''}
                <div class="cell-entity__meta">Cleared ${esc(dateTime(item.maturedAt))}</div>`;
            } else if (item.status === 'declined' || item.status === 'cancelled') {
              timeline = `<div>Submitted ${esc(dateTime(item.createdAt))}</div>
                <div class="cell-entity__meta">Closed ${esc(dateTime(item.decidedAt))}</div>`;
            }
            const actions = [];
            if (item.status === 'pending') {
              actions.push(`<button type="button" data-action="investment-decide" data-id="${item.id}" data-decision="approve">Activate</button>`);
              actions.push(`<button type="button" class="is-danger" data-action="investment-decide" data-id="${item.id}" data-decision="decline">Decline</button>`);
            } else if (item.status === 'active') {
              if (canRelease) {
                actions.push(`<button type="button" data-action="investment-payout" data-id="${item.id}">Release payout</button>`);
              } else {
                actions.push(`<span class="cell-entity__meta">Matures ${esc(shortDate(item.maturesAt))}</span>`);
              }
            }
            return `
              <tr>
                <td>
                  <div class="cell-entity">
                    <span class="entity-mark">${esc(initials(item.ownerName))}</span>
                    <span class="cell-entity__main">
                      <span class="cell-entity__name">${esc(item.ownerName)}</span>
                      <span class="cell-entity__meta">${esc(item.ownerEmail || '')}</span>
                    </span>
                  </div>
                </td>
                <td>
                  <strong>${esc(item.planName)}</strong>
                  <div class="cell-entity__meta">${esc(item.reference || '')}</div>
                </td>
                <td class="money">${esc(usd(item.investCents))}</td>
                <td class="money">${esc(usd(item.payoutCents))}</td>
                <td>${esc(String(item.termDays))} days</td>
                <td><span class="pill pill--${investmentPill(item.status)}">${esc(item.status)}</span></td>
                <td>${timeline}</td>
                <td><div class="row-actions">${actions.length ? actions.join('') : '—'}</div></td>
              </tr>`;
          }).join('')}
        </tbody>
      </table>`;
  }

  function decideInvestment(item, decision) {
    if (decision !== 'approve') {
      confirmDialog({
        kicker: 'Investment request',
        title: `Decline ${item.planName} · ${usd(item.investCents)}?`,
        message: `${item.ownerName || 'The customer'} is notified that the investment was not completed. No money leaves the investment wallet.`,
        confirmLabel: 'Decline investment',
        danger: true,
        onConfirm: async () => {
          await api(`/api/admin/investments/${item.id}`, { method: 'POST', body: { action: 'decline' } });
          toast('Investment declined.');
          await loadInvestments();
          if (state.view === 'overview') await loadOverview();
        },
      });
      return;
    }
    openModal({
      kicker: 'Investment request',
      title: `Activate ${item.planName}?`,
      body: `
        <div class="confirm-copy">
          <p><strong>${esc(item.ownerName || 'Customer')}</strong> · ${esc(item.ownerEmail || '')}</p>
          <p>${esc(usd(item.investCents))} → ${esc(usd(item.payoutCents))} · ${esc(String(item.termDays))} days</p>
          <p>Funds move from the customer's investment wallet into the plan. It stays active until maturity, then the payout can be released to the investment wallet.</p>
        </div>
        <form class="form" data-form="investment-decide" novalidate style="margin-top:14px">
          <input type="hidden" name="id" value="${item.id}">
          <p class="fine">Activating reserves ${esc(usd(item.investCents))} from the customer's investment wallet and sets the maturity date ${esc(String(item.termDays))} days from now.</p>
          <p class="form-error" role="alert" hidden></p>
          <div class="form-actions">
            <button class="btn btn--ghost" type="button" data-action="modal-close">Cancel</button>
            <button class="btn btn--primary" type="submit">Activate investment</button>
          </div>
        </form>`,
    });
  }

  async function submitInvestmentDecision(form) {
    clearFormError();
    const data = Object.fromEntries(new FormData(form).entries());
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api(`/api/admin/investments/${data.id}`, { method: 'POST', body: { action: 'approve' } });
      closeModal();
      toast('Investment activated.');
      await loadInvestments();
      if (state.view === 'overview') await loadOverview();
    } catch (err) {
      formError(err.message || 'Could not activate the investment.');
      button.disabled = false;
    }
  }

  function releaseInvestmentPayout(item) {
    if (!item.maturesAt || Date.parse(item.maturesAt) > Date.now()) {
      toast('This investment has not reached maturity yet.', true);
      return;
    }
    confirmDialog({
      kicker: 'Maturity payout',
      title: `Release ${usd(item.payoutCents)}?`,
      message: `${item.ownerName || 'The customer'} receives the payout in their investment wallet for the ${item.planName} plan. The investment is marked matured.`,
      confirmLabel: 'Release payout',
      onConfirm: async () => {
        await api(`/api/admin/investments/${item.id}/payout`, { method: 'POST' });
        toast('Investment payout released.');
        await loadInvestments();
        if (state.view === 'overview') await loadOverview();
      },
    });
  }

  async function loadInvestmentTransfers() {
    const data = await api('/api/admin/investment-transfers');
    state.investmentTransfers = data.transfers || [];
    renderInvestmentTransfers();
  }

  function renderInvestmentTransfers() {
    const rows = state.investmentTransfers;
    if (!rows.length) {
      els.investmentTransferList.innerHTML = '<p class="table-empty">No investment wallet requests yet.</p>';
      return;
    }
    els.investmentTransferList.innerHTML = `
      <table class="data">
        <thead>
          <tr><th>Customer</th><th>Request</th><th>Source / destination</th><th>Amount</th><th>Status</th><th>Submitted</th><th>Decided</th><th>Actions</th></tr>
        </thead>
        <tbody>
          ${rows.map((t) => {
            const deposit = t.direction === 'deposit';
            const manual = deposit && (t.accountId === null || t.accountId === undefined || !t.accountId);
            const source = manual
              ? `<strong>Manual bank transfer</strong>
                 <div class="cell-entity__meta">${esc(t.senderName || 'Sender')} · ${esc(t.senderBank || 'Bank')}</div>
                 <div class="cell-entity__meta">Ref ${esc(t.reference || '—')}</div>`
              : `${esc(t.accountName || 'Account')}${t.accountLast4 ? ` ••${esc(t.accountLast4)}` : ''}`;
            return `
              <tr>
                <td>
                  <div class="cell-entity">
                    <span class="entity-mark">${esc(initials(t.ownerName))}</span>
                    <span class="cell-entity__main">
                      <span class="cell-entity__name">${esc(t.ownerName)}</span>
                      <span class="cell-entity__meta">${esc(t.ownerEmail || '')}</span>
                    </span>
                  </div>
                </td>
                <td><strong>${deposit ? 'Add funds' : 'Withdraw funds'}</strong>${manual ? '<span class="pill pill--pending" style="margin-left:6px">Manual</span>' : ''}</td>
                <td>${source}</td>
                <td class="money">${esc(usd(t.amountCents))}</td>
                <td><span class="pill pill--${investmentPill(t.status)}">${esc(t.status)}</span></td>
                <td>${esc(dateTime(t.createdAt))}</td>
                <td>${esc(t.decidedAt ? dateTime(t.decidedAt) : '—')}</td>
                <td>
                  <div class="row-actions">
                    ${t.status === 'pending' ? `
                      <button type="button" data-action="investment-transfer-decide" data-id="${t.id}" data-decision="approve">Complete</button>
                      <button type="button" class="is-danger" data-action="investment-transfer-decide" data-id="${t.id}" data-decision="decline">Decline</button>` : '—'}
                  </div>
                </td>
              </tr>`;
          }).join('')}
        </tbody>
      </table>`;
  }

  function decideInvestmentTransfer(transfer, decision) {
    const deposit = transfer.direction === 'deposit';
    const manual = deposit && (transfer.accountId === null || transfer.accountId === undefined || !transfer.accountId);
    const label = deposit ? 'add funds' : 'withdrawal';
    if (decision !== 'approve') {
      confirmDialog({
        kicker: 'Wallet request',
        title: `Decline ${usd(transfer.amountCents)} ${label}?`,
        message: deposit
          ? (manual
            ? 'The manual transfer request is closed and the customer is notified. No checking, savings or investment wallet balances change.'
            : 'The pending account transaction is removed and the customer is notified. No money moves.')
          : 'The held amount is released back to available wallet balance and the customer is notified.',
        confirmLabel: 'Decline request',
        danger: true,
        onConfirm: async () => {
          await api(`/api/admin/investment-transfers/${transfer.id}`, { method: 'POST', body: { action: 'decline' } });
          toast('Wallet request declined.');
          await loadInvestmentTransfers();
          if (state.view === 'overview') await loadOverview();
        },
      });
      return;
    }
    confirmDialog({
      kicker: 'Wallet request',
      title: `Complete ${usd(transfer.amountCents)} ${label}?`,
      message: deposit
        ? (manual
          ? `The investment wallet for ${transfer.ownerName || 'the customer'} is credited ${usd(transfer.amountCents)} from the manual bank transfer (${transfer.reference || 'no ref'}). Checking and savings accounts are not debited.`
          : `${transfer.ownerName || 'The customer'}'s account ${transfer.accountName || ''} ••${transfer.accountLast4 || ''} is debited ${usd(transfer.amountCents)} and the investment wallet is credited.`)
        : `${transfer.ownerName || 'The customer'}'s investment wallet is debited ${usd(transfer.amountCents)} and account ${transfer.accountName || ''} ••${transfer.accountLast4 || ''} is credited.`,
      confirmLabel: 'Complete request',
      onConfirm: async () => {
        await api(`/api/admin/investment-transfers/${transfer.id}`, { method: 'POST', body: { action: 'approve' } });
        toast('Wallet request completed.');
        await loadInvestmentTransfers();
        if (state.view === 'overview') await loadOverview();
      },
    });
  }

  async function loadFundingDetails() {
    const data = await api('/api/admin/investment-funding-details');
    state.fundingDetails = data.details || null;
    renderFundingDetails();
  }

  function renderFundingDetails() {
    const form = els.fundingDetailsForm;
    if (!form) return;
    const d = state.fundingDetails || {};
    const fields = ['bankName', 'accountHolder', 'accountNumber', 'routingNumber', 'swiftCode', 'instructions'];
    fields.forEach((name) => {
      const input = form.querySelector(`[name="${name}"]`);
      if (input) input.value = d[name] || '';
    });
    if (els.fundingDetailsMeta) {
      els.fundingDetailsMeta.textContent = d.updatedAt
        ? `Last updated ${dateTime(d.updatedAt)}`
        : 'These bank details are shown to customers in Add funds.';
    }
    const error = form.querySelector('.form-error');
    if (error) error.hidden = true;
  }

  async function submitFundingDetails(form) {
    clearFormError();
    const data = Object.fromEntries(new FormData(form).entries());
    const required = ['bankName', 'accountHolder', 'accountNumber', 'routingNumber'];
    for (const key of required) {
      if (!String(data[key] || '').trim()) {
        setInlineError(form, 'Complete the bank, account holder, account number and routing number.');
        return;
      }
    }
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const result = await api('/api/admin/investment-funding-details', {
        method: 'PATCH',
        body: {
          bankName: data.bankName,
          accountHolder: data.accountHolder,
          accountNumber: data.accountNumber,
          routingNumber: data.routingNumber,
          swiftCode: data.swiftCode || '',
          instructions: data.instructions || '',
        },
      });
      state.fundingDetails = result.details || state.fundingDetails;
      renderFundingDetails();
      toast('Funding details saved.');
    } catch (err) {
      setInlineError(form, err.message || 'Could not save funding details.');
      button.disabled = false;
    }
  }

  async function loadInvestmentPlans() {
    const data = await api('/api/admin/investment-plans');
    state.investmentPlans = data.plans || [];
    renderInvestmentPlans();
  }

  function renderInvestmentPlans() {
    const rows = state.investmentPlans;
    if (!rows.length) {
      els.investmentPlanList.innerHTML = '<p class="table-empty">No investment plans yet. Create one to offer it to customers.</p>';
      return;
    }
    els.investmentPlanList.innerHTML = `
      <table class="data">
        <thead>
          <tr><th>Plan</th><th>Invest</th><th>Payout</th><th>Return</th><th>Term</th><th>Accent</th><th>Icon</th><th>Order</th><th>Status</th><th>Actions</th></tr>
        </thead>
        <tbody>
          ${rows.map((plan) => {
            const ratio = Number(plan.payoutCents || 0) / Math.max(1, Number(plan.investCents || 0));
            const multiple = Number.isInteger(ratio) ? `${ratio}×` : `${ratio.toFixed(1)}×`;
            return `
              <tr>
                <td>
                  <div class="cell-entity">
                    <span class="entity-mark investment-accent--${esc(plan.accent)}">${esc(initials(plan.name))}</span>
                    <span class="cell-entity__main">
                      <span class="cell-entity__name">${esc(plan.name)}</span>
                      <span class="cell-entity__meta" style="white-space:normal">${esc(plan.tagline || '')}</span>
                    </span>
                  </div>
                </td>
                <td class="money">${esc(usd(plan.investCents))}</td>
                <td class="money">${esc(usd(plan.payoutCents))}</td>
                <td>${esc(multiple)}</td>
                <td>${esc(String(plan.termDays))} days</td>
                <td><span class="pill pill--topic">${esc(plan.accent)}</span></td>
                <td><span class="pill pill--topic">${esc(plan.icon || 'trend')}</span></td>
                <td>${esc(String(plan.sortOrder))}</td>
                <td><span class="pill pill--${plan.enabled ? 'active' : 'suspended'}">${plan.enabled ? 'Enabled' : 'Disabled'}</span></td>
                <td>
                  <div class="row-actions">
                    <button type="button" data-action="edit-plan" data-id="${plan.id}">Edit</button>
                    <button type="button" data-action="toggle-plan" data-id="${plan.id}">${plan.enabled ? 'Disable' : 'Enable'}</button>
                    <button type="button" class="is-danger" data-action="delete-plan" data-id="${plan.id}">Delete</button>
                  </div>
                </td>
              </tr>`;
          }).join('')}
        </tbody>
      </table>`;
  }

  function openPlanModal(plan) {
    const p = plan || {};
    const editing = Boolean(p.id);
    const accentOptions = PLAN_ACCENTS.map((accent) => (
      `<option value="${accent.value}"${(p.accent || 'emerald') === accent.value ? ' selected' : ''}>${esc(accent.label)}</option>`
    )).join('');
    const iconOptions = PLAN_ICONS.map((icon) => (
      `<option value="${icon.value}"${(p.icon || 'trend') === icon.value ? ' selected' : ''}>${esc(icon.label)}</option>`
    )).join('');
    openModal({
      kicker: editing ? 'Edit investment plan' : 'New investment plan',
      title: editing ? p.name : 'Create an investment plan',
      body: `
        <form class="form" data-form="investment-plan" novalidate>
          <input type="hidden" name="id" value="${editing ? p.id : ''}">
          <label class="field">
            <span>Plan name</span>
            <input name="name" value="${esc(p.name || '')}" placeholder="Starter" maxlength="60" autocomplete="off" required>
          </label>
          <label class="field">
            <span>Tagline</span>
            <input name="tagline" value="${esc(p.tagline || '')}" placeholder="Short customer-facing description" maxlength="160" autocomplete="off">
          </label>
          <div class="form-grid">
            <label class="field">
              <span>Investment amount</span>
              <div class="money-input">
                <span aria-hidden="true">$</span>
                <input name="invest" inputmode="decimal" value="${editing ? esc(centsToInput(p.investCents)) : ''}" placeholder="1,000.00" aria-label="Investment amount" required>
              </div>
            </label>
            <label class="field">
              <span>Total payout</span>
              <div class="money-input">
                <span aria-hidden="true">$</span>
                <input name="payout" inputmode="decimal" value="${editing ? esc(centsToInput(p.payoutCents)) : ''}" placeholder="5,000.00" aria-label="Total payout" required>
              </div>
            </label>
          </div>
          <div class="form-grid">
            <label class="field">
              <span>Term (days)</span>
              <input name="termDays" type="number" min="1" max="1825" step="1" value="${editing ? esc(String(p.termDays)) : '30'}" required>
            </label>
            <label class="field">
              <span>Sort order</span>
              <input name="sortOrder" type="number" min="0" max="100000" step="1" value="${editing ? esc(String(p.sortOrder)) : '100'}">
            </label>
          </div>
          <div class="form-grid">
            <label class="field">
              <span>Accent</span>
              <select name="accent">${accentOptions}</select>
            </label>
            <label class="field">
              <span>Icon</span>
              <select name="icon">${iconOptions}</select>
            </label>
            <label class="check-field" style="align-self:end">
              <input name="enabled" type="checkbox" ${!editing || p.enabled ? 'checked' : ''}>
              <span>Visible to customers</span>
            </label>
          </div>
          <p class="fine">Customers can start this plan from their investment wallet once it is visible. Deleting a plan hides it from new requests while existing investments keep their plan name and terms.</p>
          <p class="form-error" role="alert" hidden></p>
          <div class="form-actions">
            <button class="btn btn--ghost" type="button" data-action="modal-close">Cancel</button>
            <button class="btn btn--primary" type="submit">${editing ? 'Save plan' : 'Create plan'}</button>
          </div>
        </form>`,
    });
  }

  async function submitInvestmentPlan(form) {
    clearFormError();
    const data = Object.fromEntries(new FormData(form).entries());
    const name = String(data.name || '').trim();
    if (!name) return formError('Enter the plan name.');
    const investCents = dollarsToCents(data.invest);
    if (!investCents || investCents < 100) return formError('Enter an investment amount of at least $1.00.');
    const payoutCents = dollarsToCents(data.payout);
    if (!payoutCents || payoutCents < investCents) {
      return formError('The total payout must be at least the investment amount.');
    }
    const termDays = Number(data.termDays);
    if (!Number.isInteger(termDays) || termDays < 1 || termDays > 1825) {
      return formError('Enter a term from 1 to 1825 days.');
    }
    const sortOrder = Number(data.sortOrder === '' ? 100 : data.sortOrder);
    if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 100000) {
      return formError('Enter a sort order from 0 to 100000.');
    }
    const accent = PLAN_ACCENTS.some((item) => item.value === data.accent) ? data.accent : 'emerald';
    const icon = PLAN_ICONS.some((item) => item.value === data.icon) ? data.icon : 'trend';
    const enabled = form.querySelector('[name="enabled"]').checked;
    const planId = form.dataset.planId || data.id || '';
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const body = {
        name,
        tagline: String(data.tagline || '').trim(),
        investCents,
        payoutCents,
        termDays,
        accent,
        icon,
        enabled,
        sortOrder,
      };
      if (planId) {
        await api(`/api/admin/investment-plans/${planId}`, { method: 'PATCH', body });
        toast('Investment plan updated.');
      } else {
        await api('/api/admin/investment-plans', { method: 'POST', body });
        toast('Investment plan created.');
      }
      closeModal();
      await loadInvestmentPlans();
    } catch (err) {
      formError(err.message || 'Could not save the investment plan.');
      button.disabled = false;
    }
  }

  function toggleInvestmentPlan(plan) {
    const next = !plan.enabled;
    confirmDialog({
      kicker: 'Investment plan',
      title: `${next ? 'Enable' : 'Disable'} ${plan.name}?`,
      message: next
        ? 'Customers can see and start this plan again.'
        : 'The plan is hidden from customers. Existing investments continue unchanged.',
      confirmLabel: next ? 'Enable plan' : 'Disable plan',
      danger: !next,
      onConfirm: async () => {
        await api(`/api/admin/investment-plans/${plan.id}`, {
          method: 'PATCH',
          body: { enabled: next },
        });
        toast(next ? 'Investment plan enabled.' : 'Investment plan disabled.');
        await loadInvestmentPlans();
      },
    });
  }

  function deleteInvestmentPlan(plan) {
    confirmDialog({
      kicker: 'Delete investment plan',
      title: `Delete ${plan.name}?`,
      message: 'It is removed from the customer app straight away. Existing investments keep their plan name, amounts and term. This cannot be undone.',
      confirmLabel: 'Delete plan',
      danger: true,
      onConfirm: async () => {
        await api(`/api/admin/investment-plans/${plan.id}`, { method: 'DELETE' });
        toast('Investment plan deleted.');
        await loadInvestmentPlans();
      },
    });
  }

  // ------------------------------------------------------------------ loans

  async function loadLoans() {
    const data = await api('/api/admin/loans');
    state.loans = data.loans || [];
    renderLoans();
  }

  function renderLoans() {
    const rows = state.loans;
    if (!rows.length) {
      els.loanList.innerHTML = '<p class="table-empty">No loan requests yet.</p>';
      return;
    }
    els.loanList.innerHTML = `
      <table class="data">
        <thead>
          <tr><th>Customer</th><th>Account</th><th>Amount</th><th>Term</th><th>Monthly</th><th>Purpose</th><th>Status</th><th>Requested</th><th>Actions</th></tr>
        </thead>
        <tbody>
          ${rows.map((l) => `
            <tr>
              <td>
                <div class="cell-entity">
                  <span class="entity-mark">${esc(initials(l.ownerName))}</span>
                  <span class="cell-entity__main">
                    <span class="cell-entity__name">${esc(l.ownerName)}</span>
                    <span class="cell-entity__meta">${esc(l.ownerEmail || '')}</span>
                  </span>
                </div>
              </td>
              <td>${esc(l.accountName || '')} ••${esc(l.accountLast4 || '')}</td>
              <td class="money">${esc(usd(l.principalCents))}</td>
              <td>${esc(String(l.termMonths))} months</td>
              <td class="money">${esc(usd(l.monthlyPaymentCents))}</td>
              <td>${esc(l.purpose || '—')}</td>
              <td><span class="pill pill--${l.status === 'approved' || l.status === 'repaid' ? 'active' : l.status === 'declined' || l.status === 'cancelled' ? 'suspended' : 'pending'}">${esc(l.status)}</span>${l.status === 'approved' ? `<div class="cell-entity__meta">Balance ${esc(usd(l.balanceCents))}</div>` : ''}</td>
              <td>${esc(dateTime(l.createdAt))}</td>
              <td>
                <div class="row-actions">
                  ${l.status === 'pending' ? `
                    <button type="button" data-action="loan-decide" data-id="${l.id}" data-decision="approve">Approve</button>
                    <button type="button" class="is-danger" data-action="loan-decide" data-id="${l.id}" data-decision="decline">Decline</button>` : '—'}
                </div>
              </td>
            </tr>`).join('')}
        </tbody>
      </table>`;
  }

  function decideLoan(loan, decision) {
    if (decision !== 'approve') {
      confirmDialog({
        kicker: 'Loan request',
        title: `Decline ${usd(loan.principalCents)}?`,
        message: `${loan.ownerName || 'The customer'} is notified that the loan was not approved. No money moves.`,
        confirmLabel: 'Decline loan',
        danger: true,
        onConfirm: async () => {
          await api(`/api/admin/loans/${loan.id}`, { method: 'POST', body: { action: 'decline' } });
          toast('Loan declined.');
          await loadLoans();
        },
      });
      return;
    }
    openModal({
      kicker: 'Loan request',
      title: `Approve ${usd(loan.principalCents)}?`,
      body: `
        <div class="confirm-copy">
          <p><strong>${esc(loan.ownerName || 'Customer')}</strong> · ${esc(loan.ownerEmail || '')}</p>
          <p>${esc(usd(loan.principalCents))} over ${esc(String(loan.termMonths))} months · ${esc(usd(loan.monthlyPaymentCents))}/month</p>
          <p>Into ${esc(loan.accountName || '')} ••${esc(loan.accountLast4 || '')}${loan.purpose ? ` · ${esc(loan.purpose)}` : ''}</p>
        </div>
        <form class="form" data-form="loan-decide" novalidate style="margin-top:14px">
          <input type="hidden" name="id" value="${loan.id}">
          <p class="fine">Approving adds ${esc(usd(loan.principalCents))} to the customer's account and starts the loan. Money moves only at this step.</p>
          <p class="form-error" role="alert" hidden></p>
          <div class="form-actions">
            <button class="btn btn--ghost" type="button" data-action="modal-close">Cancel</button>
            <button class="btn btn--primary" type="submit">Approve loan</button>
          </div>
        </form>`,
    });
  }

  async function submitLoanDecision(form) {
    clearFormError();
    const data = Object.fromEntries(new FormData(form).entries());
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api(`/api/admin/loans/${data.id}`, { method: 'POST', body: { action: 'approve' } });
      closeModal();
      toast('Loan approved and funded.');
      await loadLoans();
      if (state.view === 'overview') await loadOverview();
    } catch (err) {
      formError(err.message || 'Could not approve the loan.');
      button.disabled = false;
    }
  }

  // --------------------------------------------------------------- support

  function supportBadge(count) {
    const badge = document.getElementById('supportBadge');
    if (!badge) return;
    const total = Number(count || 0);
    badge.textContent = total > 9 ? '9+' : String(total);
    badge.hidden = total <= 0;
  }

  function supportListSignature() {
    return JSON.stringify([
      els.supportCategoryFilter ? els.supportCategoryFilter.value : '',
      state.support.map((t) => [
        t.id,
        t.status,
        t.category || 'other',
        t.subject || '',
        t.body || '',
        (t.messages || []).length,
        t.unread || 0,
        t.typing ? Boolean(t.typing.customer) : false,
        t.reply || '',
      ]),
    ]);
  }

  function ticketSignature(ticket) {
    return JSON.stringify([
      (ticket.messages || []).map((m) => [
        m.author, m.body, m.createdAt, m.readAt || '', Boolean(m.auto),
        m.attachment ? [m.attachment.name, m.attachment.mime, (m.attachment.dataUrl || '').length] : null,
      ]),
      ticket.typing ? Boolean(ticket.typing.customer) : false,
    ]);
  }

  function latestCustomerMessageAt(ticket) {
    const seen = ((ticket && ticket.messages) || []).filter((m) => m.author === 'customer');
    return seen.length ? seen[seen.length - 1].createdAt : '';
  }

  function ticketAttachmentHtml(attachment) {
    if (!attachment || !attachment.dataUrl) return '';
    const url = esc(attachment.dataUrl);
    const name = esc(attachment.name || 'Attachment');
    if (String(attachment.mime || '').indexOf('image/') === 0) {
      return `<a class="ticket-attachment ticket-attachment--image" href="${url}" target="_blank" rel="noopener"><img src="${url}" alt="${name}" loading="lazy"><span>${name}</span></a>`;
    }
    return `<a class="ticket-attachment ticket-attachment--file" href="${url}" download="${name}" target="_blank" rel="noopener">${name}</a>`;
  }

  function ticketMessagesHtml(ticket) {
    return (ticket.messages || []).map((m) => {
      const support = m.author === 'support';
      const role = support ? (m.auto ? 'Assistant' : 'Agent') : esc(ticket.ownerName);
      const attachment = ticketAttachmentHtml(m.attachment);
      return `
        <li class="ticket-thread__msg ticket-thread__msg--${support ? (m.auto ? 'auto' : 'support') : 'customer'}">
          <span class="ticket-thread__who">${role}</span>
          <span class="ticket-thread__body">${m.body ? esc(m.body) : ''}${attachment}</span>
          <span class="ticket-thread__when">${esc(dateTime(m.createdAt))}${
            support
              ? ` · <span class="ticket-thread__state${m.readAt ? ' is-read' : ''}">${m.readAt ? 'Seen' : 'Delivered'}</span>`
              : ''
          }</span>
        </li>`;
    }).join('');
  }

  async function loadSupportMacros() {
    try {
      const data = await api('/api/admin/support/macros');
      state.supportMacros = data.macros || [];
    } catch (err) {
      // Keep existing macros if the request fails.
    }
    return state.supportMacros;
  }

  function macroOptionsHtml() {
    if (!state.supportMacros.length) return '<option value="">No saved replies yet</option>';
    return '<option value="">Insert a saved reply…</option>' + state.supportMacros.map((m) => (
      `<option value="${m.id}">${esc(m.title)}</option>`
    )).join('');
  }

  function ticketAttachmentPreviewHtml() {
    const att = state.ticketAttachment;
    if (!att) return '';
    return `
      <span class="ticket-attach-chip">
        <span>${esc(att.name)}</span>
        <button type="button" data-action="clear-ticket-attachment" aria-label="Remove attachment">×</button>
      </span>`;
  }

  function renderTicketAttachmentPreview() {
    const host = document.getElementById('ticketAttachPreview');
    if (host) host.innerHTML = ticketAttachmentPreviewHtml();
  }

  function setTicketAttachment(file) {
    if (!file) return;
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
    if (!allowed.includes(file.type)) {
      toast('Attach a JPEG, PNG, WebP image or PDF file.', true);
      return;
    }
    if (file.size > 1500000) {
      toast('Attachments must be smaller than 1.5 MB.', true);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      state.ticketAttachment = { name: file.name, mime: file.type, dataUrl: String(reader.result || '') };
      renderTicketAttachmentPreview();
    };
    reader.onerror = () => toast('The attachment could not be read.', true);
    reader.readAsDataURL(file);
  }

  function openMacrosModal() {
    openModal({
      kicker: 'Saved replies',
      title: 'Manage reply macros',
      body: '<p class="table-empty">Loading saved replies…</p>',
    });
    loadSupportMacros().then(() => renderMacrosModal()).catch((err) => formError(err.message || 'Could not load saved replies.'));
  }

  function renderMacrosModal(editMacro = null) {
    const macros = state.supportMacros || [];
    els.modalBody.innerHTML = `
      <div class="macro-list">
        ${macros.length ? macros.map((m) => `
          <div class="macro-row">
            <div class="macro-row__main">
              <strong>${esc(m.title)}</strong>
              <span>${esc(m.body)}</span>
            </div>
            <div class="row-actions">
              <button type="button" data-action="macro-edit" data-id="${m.id}">Edit</button>
              <button type="button" class="is-danger" data-action="macro-delete" data-id="${m.id}">Delete</button>
            </div>
          </div>`).join('') : '<p class="table-empty">No saved replies yet. Add one below.</p>'}
      </div>
      <form class="form" data-form="macro" novalidate style="margin-top:16px">
        <input type="hidden" name="id" value="${editMacro ? editMacro.id : ''}">
        <label class="field">
          <span>Title</span>
          <input name="title" maxlength="80" value="${editMacro ? esc(editMacro.title) : ''}" placeholder="Greeting" required>
        </label>
        <label class="field">
          <span>Reply text</span>
          <textarea name="body" rows="3" maxlength="1200" placeholder="Hi there — thanks for reaching out…" required>${editMacro ? esc(editMacro.body) : ''}</textarea>
        </label>
        <p class="form-error" role="alert" hidden></p>
        <div class="form-actions">
          ${editMacro ? '<button class="btn btn--ghost" type="button" data-action="manage-macros">Cancel edit</button>' : ''}
          <button class="btn btn--primary" type="submit">${editMacro ? 'Update saved reply' : 'Add saved reply'}</button>
        </div>
      </form>`;
  }

  function updateTicketModal() {
    if (!state.openTicketId || !els.modal.classList.contains('is-open')) return;
    const ticket = state.support.find((item) => String(item.id) === String(state.openTicketId));
    if (!ticket) return;
    const thread = document.getElementById('ticketThread');
    if (thread) {
      const signature = ticketSignature(ticket);
      if (thread.dataset.signature !== signature) {
        thread.dataset.signature = signature;
        thread.innerHTML = ticketMessagesHtml(ticket);
      }
    }
    const typing = document.getElementById('ticketTyping');
    if (typing) typing.hidden = !(ticket.typing && ticket.typing.customer);
    if (Number(ticket.unread || 0) > 0) {
      ticket.unread = 0;
      state.supportUnread = state.support.reduce(
        (total, item) => total + Number(item.unread || 0),
        0,
      );
      supportBadge(state.supportUnread);
      state.supportListSig = '';
      if (state.view === 'support') renderSupport();
      const through = latestCustomerMessageAt(ticket);
      api(`/api/admin/support/${ticket.id}/read`, {
        method: 'POST',
        body: through ? { through } : {},
      }).catch(() => {});
    }
  }

  async function loadSupport({ quiet = false } = {}) {
    const data = await api('/api/admin/support');
    state.support = data.tickets || [];
    state.supportUnread = Number(data.unread || 0);
    supportBadge(state.supportUnread);
    if (!quiet) state.supportListSig = '';
    if (!quiet || state.view === 'support') renderSupport();
    updateTicketModal();
  }

  function renderSupport() {
    const all = state.support;
    const filter = els.supportCategoryFilter ? els.supportCategoryFilter.value : '';
    const rows = filter ? all.filter((t) => (t.category || 'other') === filter) : all;
    const signature = supportListSignature();
    if (signature === state.supportListSig) return;
    state.supportListSig = signature;
    if (els.supportSummary) {
      els.supportSummary.textContent = all.length
        ? `${rows.length} of ${all.length} conversation${all.length === 1 ? '' : 's'} · ${state.supportUnread} unread`
        : 'No conversations';
    }
    if (!rows.length) {
      els.supportList.innerHTML = `<p class="table-empty">${
        all.length ? 'No conversations in this topic.' : 'No support requests.'
      }</p>`;
      return;
    }
    els.supportList.innerHTML = `
      <table class="data support-inbox-table">
        <thead>
          <tr><th>Customer</th><th>Request</th><th>Topic</th><th>Status</th><th>Received</th><th>Actions</th></tr>
        </thead>
        <tbody>
          ${rows.map((t) => {
            const last = (t.messages || [])[(t.messages || []).length - 1];
            return `
            <tr class="${t.unread ? 'is-unread' : ''}" data-action="reply-ticket" data-id="${t.id}" title="Open the conversation" style="cursor:pointer">
              <td>
                <div class="cell-entity">
                  <span class="entity-mark">${esc(initials(t.ownerName))}</span>
                  <span class="cell-entity__main">
                    <span class="cell-entity__name">${esc(t.ownerName)}${t.unread ? ` <span class="unread-badge">${t.unread}</span>` : ''}</span>
                    <span class="cell-entity__meta">${esc(t.ownerEmail || '')}</span>
                  </span>
                </div>
              </td>
              <td style="max-width:340px">
                <strong>${esc(t.subject)}</strong>
                <div class="cell-entity__meta" style="white-space:normal">${esc((last && last.body) || t.body)}</div>
                <div class="cell-entity__meta">${(t.messages || []).length} message${(t.messages || []).length === 1 ? '' : 's'}${t.unread ? ` · <strong>${t.unread} new</strong>` : ''}${t.humanRequested ? ' · specialist requested' : ''}${t.typing && t.typing.customer ? ' · typing…' : ''}${last && last.attachment ? ' · attachment' : ''}${t.reply ? ` · last reply: ${esc(t.reply)}` : ''}</div>
              </td>
              <td><span class="pill pill--topic">${esc(topicLabel(t.category))}</span></td>
              <td><span class="pill pill--${t.status === 'closed' ? 'suspended' : t.status === 'answered' ? 'active' : 'pending'}">${esc(t.status)}</span></td>
              <td>${esc(dateTime(t.createdAt))}</td>
              <td>
                <div class="row-actions">
                  <button type="button" data-action="reply-ticket" data-id="${t.id}">${t.reply ? 'Open chat' : 'Reply'}</button>
                  ${t.status !== 'closed' ? `<button type="button" class="is-danger" data-action="close-ticket" data-id="${t.id}">Close</button>` : '—'}
                </div>
              </td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>`;
  }

  async function replyTicket(ticket) {
    state.openTicketId = ticket.id;
    state.ticketAttachment = null;
    await loadSupportMacros();
    openModal({
      kicker: 'Support reply',
      title: ticket.subject,
      wide: true,
      focus: 'textarea[name="reply"]',
      body: `
        <div class="confirm-copy ticket-meta">
          <span><strong>${esc(ticket.ownerName)}</strong> · ${esc(ticket.ownerEmail || '')}</span>
          <span class="ticket-meta__tags">
            ${ticket.humanRequested ? '<span class="pill pill--pending">Specialist requested</span>' : ''}
            <span class="pill pill--topic">${esc(topicLabel(ticket.category))}</span>
          </span>
        </div>
        <ol class="ticket-thread ticket-thread--chat" id="ticketThread" data-signature="${esc(ticketSignature(ticket))}">
          ${ticketMessagesHtml(ticket)}
        </ol>
        <p class="ticket-typing" id="ticketTyping" hidden>
          <span class="ticket-dots" aria-hidden="true"><i></i><i></i><i></i></span> Customer is typing…
        </p>
        <form class="form ticket-reply-form" data-form="ticket" novalidate style="margin-top:14px">
          <input type="hidden" name="id" value="${ticket.id}">
          <div class="ticket-reply-tools">
            <label class="field field--inline">
              <span>Saved reply</span>
              <select id="ticketMacroPick">${macroOptionsHtml()}</select>
            </label>
            <button class="btn btn--ghost btn--sm" type="button" data-action="manage-macros">Manage saved replies</button>
          </div>
          <label class="field">
            <span>Reply</span>
            <textarea name="reply" rows="4" maxlength="2000" placeholder="Write a reply to the customer"></textarea>
          </label>
          <div class="ticket-attach-row">
            <label class="ticket-attach-btn" for="ticketAttachment">
              <svg class="icon" aria-hidden="true"><use href="#a-camera"/></svg>
              Attach image or PDF
              <input id="ticketAttachment" type="file" accept="image/jpeg,image/png,image/webp,application/pdf" hidden>
            </label>
            <span id="ticketAttachPreview"></span>
          </div>
          <p class="form-error" role="alert" hidden></p>
          <div class="form-actions">
            <button class="btn btn--ghost" type="button" data-action="modal-close">Cancel</button>
            <button class="btn btn--primary" type="submit">Send reply</button>
          </div>
        </form>`,
    });
    const through = latestCustomerMessageAt(ticket);
    api(`/api/admin/support/${ticket.id}/read`, {
      method: 'POST',
      body: through ? { through } : {},
    })
      .then(() => {
        ticket.unread = 0;
        state.supportUnread = state.support.reduce((total, item) => total + (item.unread || 0), 0);
        supportBadge(state.supportUnread);
        state.supportListSig = '';
        renderSupport();
      })
      .catch(() => {});
  }

  async function submitTicket(form) {
    clearFormError();
    const data = Object.fromEntries(new FormData(form).entries());
    const reply = String(data.reply || '').trim();
    const attachment = state.ticketAttachment;
    if (!reply && !attachment) {
      formError('Write a reply or attach a file before sending.');
      return;
    }
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const ticket = state.support.find((item) => String(item.id) === String(data.id));
      const through = latestCustomerMessageAt(ticket);
      const payload = { reply, status: 'answered', ...(through ? { through } : {}) };
      if (attachment) {
        payload.attachment = { name: attachment.name, mime: attachment.mime, data: attachment.dataUrl };
      }
      await api(`/api/admin/support/${data.id}/reply`, {
        method: 'POST',
        body: payload,
      });
      state.ticketAttachment = null;
      closeModal();
      toast('Reply sent to the customer.');
      await loadSupport();
    } catch (err) {
      formError(err.message || 'The reply could not be sent.');
      button.disabled = false;
    }
  }

  async function submitMacro(form) {
    const data = Object.fromEntries(new FormData(form).entries());
    const title = String(data.title || '').trim();
    const body = String(data.body || '').trim();
    if (!title || !body) {
      setInlineError(form, 'Add a title and reply text for the saved reply.');
      return;
    }
    const button = form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      if (data.id) {
        await api(`/api/admin/support/macros/${data.id}`, { method: 'PATCH', body: { title, body } });
        toast('Saved reply updated.');
      } else {
        await api('/api/admin/support/macros', { method: 'POST', body: { title, body } });
        toast('Saved reply added.');
      }
      await loadSupportMacros();
      renderMacrosModal();
    } catch (err) {
      setInlineError(form, err.message || 'Could not save the reply.');
      button.disabled = false;
    }
  }

  function deleteMacro(macro) {
    confirmDialog({
      kicker: 'Saved replies',
      title: `Delete “${macro.title}”?`,
      message: 'This saved reply will no longer be available in the reply composer.',
      confirmLabel: 'Delete saved reply',
      danger: true,
      onConfirm: async () => {
        await api(`/api/admin/support/macros/${macro.id}`, { method: 'DELETE' });
        await loadSupportMacros();
        toast('Saved reply deleted.');
        openMacrosModal();
        return 'keep-open';
      },
    });
  }

  function closeTicket(ticket) {
    confirmDialog({
      kicker: 'Support ticket',
      title: `Close “${ticket.subject}”?`,
      message: 'The customer keeps the thread and sees it as closed. You can still reply again later.',
      confirmLabel: 'Close ticket',
      danger: true,
      onConfirm: async () => {
        await api(`/api/admin/support/${ticket.id}/reply`, {
          method: 'POST',
          body: { reply: ticket.reply || '', status: 'closed' },
        });
        toast('Ticket closed.');
        await loadSupport();
      },
    });
  }

  // --------------------------------------------------------------- security

  function recoveryPill(recovery) {
    const total = Number((recovery && recovery.total) || 0);
    const remaining = Number((recovery && recovery.remaining) || 0);
    if (!total) return { label: 'Not generated', cls: 'pill--suspended' };
    if (!remaining) return { label: 'No codes left', cls: 'pill--suspended' };
    if (remaining <= 2) return { label: `${remaining} left`, cls: 'pill--pending' };
    return { label: `${remaining} of ${total} left`, cls: 'pill--active' };
  }

  function renderSecurity() {
    const recovery = state.security || { total: 0, remaining: 0, used: 0, generatedAt: null, lastUsedAt: null };
    const total = Number(recovery.total || 0);
    const remaining = Number(recovery.remaining || 0);
    const used = Number(recovery.used || 0);
    if (els.recoveryHealth) {
      const pill = recoveryPill(recovery);
      els.recoveryHealth.className = `pill ${pill.cls}`;
      els.recoveryHealth.textContent = pill.label;
    }
    if (!els.securitySummary) return;
    let summary;
    if (!total) summary = 'No recovery codes exist yet. Generate a set so you can reset the admin password without email.';
    else if (!remaining) summary = 'All recovery codes have been used. Generate a new set now so you are not locked out.';
    else summary = `${remaining} of ${total} single-use recovery codes remain. Each code resets the admin password once.`;
    const dots = total
      ? Array.from({ length: total }, (_, index) => `<i class="${index < remaining ? 'is-live' : ''}"></i>`).join('')
      : '';
    els.securitySummary.innerHTML = `
      <p class="security-lede">${esc(summary)}</p>
      ${total ? `<div class="recovery-meter" aria-hidden="true">${dots}</div>` : ''}
      <dl class="security-facts">
        <div><dt>Codes generated</dt><dd>${total ? `${used} used · ${remaining} ready` : '—'}</dd></div>
        <div><dt>Last generated</dt><dd>${esc(recovery.generatedAt ? dateTime(recovery.generatedAt) : 'Not generated')}</dd></div>
        <div><dt>Last used</dt><dd>${esc(recovery.lastUsedAt ? dateTime(recovery.lastUsedAt) : 'Never')}</dd></div>
        <div><dt>Storage</dt><dd>Hashed at rest · shown once</dd></div>
      </dl>`;
  }

  async function loadSecurity() {
    const data = await api('/api/admin/security');
    state.security = data.recovery || null;
    renderSecurity();
  }

  async function submitRecovery(form) {
    setInlineError(form, '');
    const data = Object.fromEntries(new FormData(form).entries());
    const password = String(data.password || '');
    if (!password) {
      setInlineError(form, 'Enter your current admin password.');
      const field = form.querySelector('[name="password"]');
      if (field) field.focus();
      return;
    }
    const button = form.querySelector('[type="submit"]');
    const label = button ? button.textContent : '';
    if (button) {
      button.disabled = true;
      button.textContent = 'Generating…';
    }
    try {
      const result = await api('/api/admin/security/recovery-codes', {
        method: 'POST',
        body: { password },
      });
      form.reset();
      state.security = result.recovery || state.security;
      renderSecurity();
      toast('New recovery codes generated. Save them now.');
      showRecoveryCodes(result.recoveryCodes || []);
    } catch (err) {
      setInlineError(form, err.message || 'Could not generate new recovery codes.');
      const field = form.querySelector('[name="password"]');
      if (field) {
        field.focus();
        field.select();
      }
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = label;
      }
    }
  }

  function showRecoveryCodes(codes) {
    recoveryModalCodes = Array.isArray(codes) ? codes.slice() : [];
    if (!recoveryModalCodes.length) return;
    openModal({
      kicker: 'New recovery codes',
      title: 'Save these codes now',
      body: `
        <p class="confirm-copy">These ${recoveryModalCodes.length} single-use codes are shown once. Every previous code has been disabled. Keep them somewhere safe.</p>
        <ol class="recovery-code-list" id="recoveryCodeList">
          ${recoveryModalCodes.map((code) => `<li><code>${esc(code)}</code></li>`).join('')}
        </ol>
        <p class="recovery-notice" id="recoveryModalNotice" role="status" hidden></p>
        <div class="form-actions" style="margin-top:14px;flex-wrap:wrap">
          <button class="btn btn--ghost" type="button" data-recovery-copy>Copy codes</button>
          <button class="btn btn--ghost" type="button" data-recovery-download>Download .txt</button>
          <button class="btn btn--primary" type="button" data-action="modal-close">Done</button>
        </div>`,
    });
  }

  function recoveryNotice(message) {
    const box = document.getElementById('recoveryModalNotice');
    if (!box) return;
    box.textContent = message || '';
    box.hidden = !message;
  }

  async function copyRecoveryCodes() {
    if (!recoveryModalCodes.length) return;
    const text = recoveryModalCodes.join('\n');
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
      }
      recoveryNotice('Recovery codes copied.');
    } catch (err) {
      recoveryNotice('Could not copy automatically. Select the codes and copy them manually.');
    }
  }

  function downloadRecoveryCodes() {
    if (!recoveryModalCodes.length) return;
    const content = [
      'Futurebank admin recovery codes',
      'Each code can be used once to reset the admin password.',
      'Keep these codes somewhere safe.',
      '',
      ...recoveryModalCodes,
      '',
    ].join('\n');
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'futurebank-admin-recovery-codes.txt';
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    recoveryNotice('Recovery codes downloaded.');
  }

  // ------------------------------------------------------------------- faqs

  function findFaq(id) {
    return state.faqs.find((item) => String(item.id) === String(id)) || null;
  }

  async function loadFaqs() {
    const data = await api('/api/admin/faqs');
    state.faqs = data.faqs || [];
    renderFaqs();
  }

  function renderFaqs() {
    const filter = els.faqCategoryFilter ? els.faqCategoryFilter.value : '';
    const rows = filter ? state.faqs.filter((f) => (f.category || 'other') === filter) : state.faqs;
    if (!rows.length) {
      els.faqList.innerHTML = `<p class="table-empty">${
        state.faqs.length
          ? 'No FAQs in this topic.'
          : 'No FAQs yet. Add one to show it in the customer Service Centre.'
      }</p>`;
      return;
    }
    els.faqList.innerHTML = `
      <table class="data">
        <thead>
          <tr><th>Question</th><th>Topic</th><th>Order</th><th>Status</th><th>Updated</th><th>Actions</th></tr>
        </thead>
        <tbody>
          ${rows.map((f) => {
            const en = (f.translations && f.translations.en) || {};
            return `
              <tr data-action="edit-faq" data-id="${f.id}" title="Edit this FAQ" style="cursor:pointer">
                <td style="max-width:420px">
                  <strong>${esc(en.q || '(missing English question)')}</strong>
                  <div class="cell-entity__meta" style="white-space:normal">${esc(en.a || '')}</div>
                </td>
                <td><span class="pill pill--topic">${esc(topicLabel(f.category))}</span></td>
                <td>${esc(f.sortOrder)}</td>
                <td>
                  <span class="pill ${f.enabled ? 'pill--active' : 'pill--suspended'}">${f.enabled ? 'Visible' : 'Hidden'}</span>
                  ${f.popular ? '<span class="pill pill--pending">Popular</span>' : ''}
                </td>
                <td>${esc(shortDate(f.updatedAt))}</td>
                <td>
                  <div class="row-actions">
                    <button type="button" data-action="edit-faq" data-id="${f.id}">Edit</button>
                    <button type="button" class="is-danger" data-action="delete-faq" data-id="${f.id}">Delete</button>
                  </div>
                </td>
              </tr>`;
          }).join('')}
        </tbody>
      </table>`;
  }

  function openFaqModal(faq) {
    const editing = Boolean(faq);
    const tr = (faq && faq.translations) || {};
    const langBlocks = FAQ_LANGUAGES.map(({ code, label }) => {
      const entry = tr[code] || {};
      return `
        <details class="faq-lang" data-faq-lang="${code}" ${code === 'en' ? 'open' : ''}>
          <summary>
            <span class="faq-lang__code">${esc(code.toUpperCase())}</span>
            <span class="faq-lang__name">${esc(label)}</span>
            <span class="faq-lang__preview">${esc(entry.q || 'Not written yet')}</span>
          </summary>
          <div class="faq-lang__fields">
            <label class="field">
              <span>Question (${esc(label)})</span>
              <input name="q_${code}" data-faq-q value="${esc(entry.q || '')}" maxlength="180" placeholder="Question shown to customers" required>
            </label>
            <label class="field">
              <span>Answer (${esc(label)})</span>
              <textarea name="a_${code}" data-faq-a rows="3" maxlength="2400" placeholder="Answer shown to customers" required>${esc(entry.a || '')}</textarea>
            </label>
          </div>
        </details>`;
    }).join('');
    openModal({
      kicker: editing ? 'Edit FAQ' : 'New FAQ',
      title: editing ? ((tr.en && tr.en.q) || 'Edit FAQ') : 'Add a help centre FAQ',
      wide: true,
      focus: 'input[name="q_en"]',
      body: `
        <form class="form" data-form="faq" data-faq-id="${editing ? faq.id : ''}" novalidate>
          <div class="faq-meta-grid">
            <label class="field">
              <span>Topic</span>
              <select name="category">
                ${Object.keys(SUPPORT_TOPIC_LABELS).map((key) => `
                  <option value="${key}" ${(faq ? faq.category : 'other') === key ? 'selected' : ''}>${esc(topicLabel(key))}</option>
                `).join('')}
              </select>
            </label>
            <label class="field">
              <span>Sort order</span>
              <input name="sortOrder" type="number" min="0" max="9999" step="1" value="${esc(faq ? faq.sortOrder : 100)}">
            </label>
            <label class="check-field">
              <input name="popular" type="checkbox" ${faq && faq.popular ? 'checked' : ''}>
              <span>Show in popular answers</span>
            </label>
            <label class="check-field">
              <input name="enabled" type="checkbox" ${!faq || faq.enabled ? 'checked' : ''}>
              <span>Visible in the Service Centre</span>
            </label>
          </div>
          <div class="faq-langs">
            ${langBlocks}
          </div>
          <p class="form-error" role="alert" hidden></p>
          <div class="form-actions">
            <button class="btn btn--ghost" type="button" data-action="modal-close">Cancel</button>
            <button class="btn btn--primary" type="submit">${editing ? 'Save changes' : 'Add FAQ'}</button>
          </div>
        </form>`,
    });
  }

  async function submitFaq(form) {
    const errBox = form.querySelector('.form-error');
    const showError = (message) => {
      if (!errBox) return;
      errBox.textContent = message;
      errBox.hidden = false;
    };
    if (errBox) errBox.hidden = true;

    const category = form.querySelector('[name="category"]').value;
    if (!Object.prototype.hasOwnProperty.call(SUPPORT_TOPIC_LABELS, category)) {
      showError('Choose a topic.');
      return;
    }
    const orderField = form.querySelector('[name="sortOrder"]');
    const rawOrder = String(orderField.value || '').trim();
    const sortOrder = rawOrder === '' ? 100 : Number(rawOrder);
    if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 9999) {
      showError('Enter a sort order from 0 to 9999.');
      orderField.focus();
      return;
    }
    const popular = form.querySelector('[name="popular"]').checked;
    const enabled = form.querySelector('[name="enabled"]').checked;

    const translations = {};
    for (const { code, label } of FAQ_LANGUAGES) {
      const block = form.querySelector(`[data-faq-lang="${code}"]`);
      const qField = block.querySelector('[data-faq-q]');
      const aField = block.querySelector('[data-faq-a]');
      const q = qField.value.trim();
      const a = aField.value.trim();
      if (!q || !a) {
        if (block.tagName === 'DETAILS') block.open = true;
        showError(`Add the question and answer in ${label}.`);
        const target = !q ? qField : aField;
        if (target) target.focus();
        return;
      }
      translations[code] = { q, a };
    }

    const faqId = form.dataset.faqId || '';
    const button = form.querySelector('[type="submit"]');
    const label = button ? button.textContent : '';
    if (button) {
      button.disabled = true;
      button.textContent = 'Saving…';
    }
    try {
      const body = { category, popular, sortOrder, enabled, translations };
      if (faqId) {
        await api(`/api/admin/faqs/${faqId}`, { method: 'PATCH', body });
        toast('FAQ updated.');
      } else {
        await api('/api/admin/faqs', { method: 'POST', body });
        toast('FAQ added.');
      }
      closeModal();
      await loadFaqs().catch(() => toast('FAQ saved, but the list could not be refreshed.', true));
    } catch (err) {
      showError(err.message || 'Could not save the FAQ.');
      if (button) {
        button.disabled = false;
        button.textContent = label;
      }
    }
  }

  function deleteFaq(faq) {
    const title = (faq.translations && faq.translations.en && faq.translations.en.q) || 'this FAQ';
    confirmDialog({
      kicker: 'Delete FAQ',
      title: `Delete “${title}”?`,
      message: 'It is removed from the customer Service Centre straight away. This cannot be undone.',
      confirmLabel: 'Delete FAQ',
      danger: true,
      onConfirm: async () => {
        await api(`/api/admin/faqs/${faq.id}`, { method: 'DELETE' });
        toast('FAQ deleted.');
        await loadFaqs();
      },
    });
  }

  // -------------------------------------------------------- customer detail

  async function openCustomerDetail(customer) {
    let data;
    try {
      data = await api(`/api/admin/customers/${customer.id}`);
    } catch (err) {
      toast(err.message || 'Could not load the customer.', true);
      return;
    }
    const c = data.customer || customer;
    const accounts = data.accounts || [];
    const txns = (data.transactions || []).slice(0, 8);
    const support = data.support || [];
    const deposits = data.deposits || [];
    const logins = data.loginEvents || [];

    openModal({
      kicker: 'Customer record',
      title: c.name,
      body: `
        <div class="confirm-copy" style="display:flex;gap:12px;align-items:flex-start">
          <span class="entity-mark entity-mark--avatar" style="width:44px;height:44px;flex:none;overflow:hidden;padding:0">
            ${c.hasAvatar
              ? `<img src="/api/admin/customers/${c.id}/avatar?v=${encodeURIComponent(c.avatarUpdatedAt || '1')}" alt="" style="width:100%;height:100%;object-fit:cover">`
              : esc(initials(c.name))}
          </span>
          <span style="flex:1;min-width:0">
            <strong>${esc(c.email)}</strong> · ${esc(c.phone || 'No phone')}
            <p style="margin:6px 0 0">${esc([c.addressLine, c.city, c.state, c.zip].filter(Boolean).join(', ') || 'No address on file')}</p>
            <p style="margin:6px 0 0">Status: <span class="pill pill--${c.status === 'active' ? 'active' : 'suspended'}">${esc(c.status)}</span> · ${esc(c.accountCount)} accounts · ${esc(usd(c.totalBalanceCents))}</p>
          </span>
        </div>
        <h3 style="margin:18px 0 8px;font-size:14px">Accounts</h3>
        ${accounts.length ? `
          <table class="data">
            <thead><tr><th>Account</th><th>Number</th><th>Type</th><th>Balance</th><th>Status</th></tr></thead>
            <tbody>${accounts.map((a) => `
              <tr><td>${esc(a.name)} ••${esc(a.last4)}</td><td>${esc(accountNumberLabel(a.accountNumber))}</td><td>${esc(typeLabel(a.type))}</td>
              <td class="money">${esc(signedUsd(a.balanceCents))}</td>
              <td><span class="pill pill--${a.status}">${esc(a.status)}</span></td></tr>`).join('')}
            </tbody>
          </table>` : '<p class="table-empty">No accounts.</p>'}
        <h3 style="margin:18px 0 8px;font-size:14px">Recent transactions</h3>
        ${txns.length ? `
          <table class="data">
            <thead><tr><th>Description</th><th>Account</th><th>Amount</th><th>When</th></tr></thead>
            <tbody>${txns.map((t) => `
              <tr><td>${esc(t.description)}</td><td>${esc(t.accountName || '')}</td>
              <td class="money">${esc(signedUsd(t.amountCents))}</td><td>${esc(dateTime(t.occurredAt))}</td></tr>`).join('')}
            </tbody>
          </table>` : '<p class="table-empty">No transactions.</p>'}
        <h3 style="margin:18px 0 8px;font-size:14px">Support &amp; deposits</h3>
        <p style="margin:0;font-size:12.5px">${support.length} support ticket${support.length === 1 ? '' : 's'} · ${deposits.length} deposit${deposits.length === 1 ? '' : 's'} · ${logins.length} recorded sign-in${logins.length === 1 ? '' : 's'}</p>
        <div class="form-actions" style="margin-top:16px">
          <button class="btn btn--ghost" type="button" data-action="modal-close">Close</button>
        </div>`,
    });
  }

  // ----------------------------------------------------------------- audit

  async function loadAudit() {
    const data = await api('/api/admin/audit');
    state.audit = data.audit || [];
    els.auditList.innerHTML = auditItems(state.audit);
  }

  // -------------------------------------------------------------- listeners

  function findCustomer(id) {
    return state.customers.find((c) => String(c.id) === String(id)) || null;
  }

  function findAccount(id) {
    return state.accounts.find((a) => String(a.id) === String(id)) || null;
  }

  function findTransaction(id) {
    return state.transactions.find((t) => String(t.id) === String(id)) || null;
  }

  function findDeposit(id) {
    return state.deposits.find((d) => String(d.id) === String(id)) || null;
  }

  function findWire(id) {
    return state.wires.find((w) => String(w.id) === String(id)) || null;
  }

  function findMoneyRequest(id) {
    return state.moneyRequests.find((r) => String(r.id) === String(id)) || null;
  }

  function findCardRequest(id) {
    return state.cardRequests.find((r) => String(r.id) === String(id)) || null;
  }

  function findLoan(id) {
    return state.loans.find((l) => String(l.id) === String(id)) || null;
  }

  function findTicket(id) {
    return state.support.find((t) => String(t.id) === String(id)) || null;
  }

  document.addEventListener('click', (event) => {
    const target = event.target;

    if (target.closest('[data-action="modal-close"]') || target.closest('[data-modal-close]')) {
      closeModal();
      return;
    }

    const nav = target.closest('[data-view]');
    if (nav) {
      showView(nav.dataset.view);
      return;
    }

    const goto = target.closest('[data-goto]');
    if (goto) {
      showView(goto.dataset.goto);
      return;
    }

    const copy = target.closest('[data-copy-password]');
    if (copy) {
      const value = document.getElementById('tempPasswordValue');
      if (value && navigator.clipboard) {
        navigator.clipboard.writeText(value.textContent).then(
          () => toast('Password copied.'),
          () => toast('Copy the password manually.', true),
        );
      } else {
        toast('Copy the password manually.', true);
      }
      return;
    }

    const recoveryCopy = target.closest('[data-recovery-copy]');
    if (recoveryCopy) {
      copyRecoveryCodes();
      return;
    }

    const recoveryDownload = target.closest('[data-recovery-download]');
    if (recoveryDownload) {
      downloadRecoveryCodes();
      return;
    }

    const action = target.closest('[data-action]');
    if (!action) return;
    const id = action.dataset.id;
    const kind = action.dataset.action;

    if (kind === 'new-faq') {
      openFaqModal(null);
    } else if (kind === 'edit-faq') {
      const faq = findFaq(id);
      if (faq) openFaqModal(faq);
    } else if (kind === 'delete-faq') {
      const faq = findFaq(id);
      if (faq) deleteFaq(faq);
    } else if (kind === 'new-customer') {
      openModal({ kicker: 'New customer', title: 'Create a customer login', body: customerForm(null) });
    } else if (kind === 'edit-customer') {
      const customer = findCustomer(id);
      if (customer) openModal({ kicker: 'Customer record', title: customer.name, body: customerForm(customer) });
    } else if (kind === 'reset-customer') {
      const customer = findCustomer(id);
      if (!customer) return;
      confirmDialog({
        kicker: 'Reset password',
        title: `Reset ${customer.name}?`,
        message: 'A new temporary password is generated, shown once, and every active session for this customer is signed out.',
        confirmLabel: 'Reset password',
        danger: true,
        onConfirm: async () => {
          const result = await api(`/api/admin/customers/${customer.id}/reset-password`, { method: 'POST' });
          showTempPassword({ name: customer.name, email: customer.email, password: result.tempPassword });
          await loadCustomers();
          return 'keep-open';
        },
      });
    } else if (kind === 'toggle-customer') {
      const customer = findCustomer(id);
      if (!customer) return;
      const next = action.dataset.status;
      confirmDialog({
        kicker: 'Customer status',
        title: next === 'suspended' ? `Suspend ${customer.name}?` : `Reactivate ${customer.name}?`,
        message: next === 'suspended'
          ? 'The customer is signed out immediately and cannot sign in until reactivated.'
          : 'The customer can sign in again with their existing password.',
        confirmLabel: next === 'suspended' ? 'Suspend' : 'Reactivate',
        danger: next === 'suspended',
        onConfirm: async () => {
          await api(`/api/admin/customers/${customer.id}`, {
            method: 'PATCH',
            body: { name: customer.name, email: customer.email, phone: customer.phone, status: next },
          });
          toast(next === 'suspended' ? 'Customer suspended.' : 'Customer reactivated.');
          await loadCustomers();
        },
      });
    } else if (kind === 'detail-customer') {
      const customer = findCustomer(id);
      if (customer) openCustomerDetail(customer);
    } else if (kind === 'deposit-review') {
      const deposit = findDeposit(id);
      if (deposit) reviewDeposit(deposit, action.dataset.status);
    } else if (kind === 'wire-decide') {
      const wire = findWire(id);
      if (wire) decideWire(wire, action.dataset.decision);
    } else if (kind === 'money-request-decide') {
      const request = findMoneyRequest(id);
      if (request) decideMoneyRequest(request, action.dataset.decision);
    } else if (kind === 'card-request-decide') {
      const request = findCardRequest(id);
      if (request) decideCardRequest(request, action.dataset.decision);
    } else if (kind === 'loan-decide') {
      const loan = findLoan(id);
      if (loan) decideLoan(loan, action.dataset.decision);
    } else if (kind === 'investment-decide') {
      const investment = findInvestment(id);
      if (investment) decideInvestment(investment, action.dataset.decision);
    } else if (kind === 'investment-payout') {
      const investment = findInvestment(id);
      if (investment) releaseInvestmentPayout(investment);
    } else if (kind === 'investment-transfer-decide') {
      const transfer = findInvestmentTransfer(id);
      if (transfer) decideInvestmentTransfer(transfer, action.dataset.decision);
    } else if (kind === 'new-plan') {
      openPlanModal(null);
    } else if (kind === 'edit-plan') {
      const plan = findInvestmentPlan(id);
      if (plan) openPlanModal(plan);
    } else if (kind === 'toggle-plan') {
      const plan = findInvestmentPlan(id);
      if (plan) toggleInvestmentPlan(plan);
    } else if (kind === 'delete-plan') {
      const plan = findInvestmentPlan(id);
      if (plan) deleteInvestmentPlan(plan);
    } else if (kind === 'reply-ticket') {
      const ticket = findTicket(id);
      if (ticket) replyTicket(ticket);
    } else if (kind === 'close-ticket') {
      const ticket = findTicket(id);
      if (ticket) closeTicket(ticket);
    } else if (kind === 'manage-macros') {
      openMacrosModal();
    } else if (kind === 'macro-edit') {
      const macro = state.supportMacros.find((m) => String(m.id) === String(id));
      if (macro) renderMacrosModal(macro);
    } else if (kind === 'macro-delete') {
      const macro = state.supportMacros.find((m) => String(m.id) === String(id));
      if (macro) deleteMacro(macro);
    } else if (kind === 'clear-ticket-attachment') {
      state.ticketAttachment = null;
      renderTicketAttachmentPreview();
    } else if (kind === 'toggle-account-group') {
      const key = String(action.dataset.userId);
      if (state.expandedCustomers.has(key)) state.expandedCustomers.delete(key);
      else state.expandedCustomers.add(key);
      renderAccounts();
    } else if (kind === 'autofill-account') {
      const account = findAccount(id);
      if (account) autoFillForm(account);
    } else if (kind === 'new-account') {
      accountForm(null);
    } else if (kind === 'new-card') {
      accountForm(null, 'card');
    } else if (kind === 'edit-account') {
      const account = findAccount(id);
      if (account) accountForm(account);
    } else if (kind === 'adjust-account') {
      const account = findAccount(id);
      if (account) adjustForm(account);
    } else if (kind === 'account-status') {
      const account = findAccount(id);
      if (account) changeAccountStatus(account, action.dataset.status);
    } else if (kind === 'new-txn') {
      transactionForm(null);
    } else if (kind === 'edit-txn') {
      const txn = findTransaction(id);
      if (txn) transactionForm(txn);
    } else if (kind === 'delete-txn') {
      const txn = findTransaction(id);
      if (txn) deleteTransaction(txn);
    }
  });

  document.addEventListener('submit', (event) => {
    const form = event.target.closest('form[data-form]');
    if (!form) return;
    event.preventDefault();
    const kind = form.dataset.form;
    if (kind === 'customer') submitCustomer(form);
    else if (kind === 'account') submitAccount(form);
    else if (kind === 'adjust') submitAdjust(form);
    else if (kind === 'transaction') submitTransaction(form);
    else if (kind === 'deposit-review') submitDepositReview(form);
    else if (kind === 'wire-decide') submitWireDecision(form);
    else if (kind === 'money-request-decide') submitMoneyRequestDecision(form);
    else if (kind === 'card-request-decide') submitCardRequestDecision(form);
    else if (kind === 'loan-decide') submitLoanDecision(form);
    else if (kind === 'investment-decide') submitInvestmentDecision(form);
    else if (kind === 'investment-plan') submitInvestmentPlan(form);
    else if (kind === 'funding-details') submitFundingDetails(form);
    else if (kind === 'autofill') submitAutoFill(form);
    else if (kind === 'ticket') submitTicket(form);
    else if (kind === 'macro') submitMacro(form);
    else if (kind === 'recovery') submitRecovery(form);
    else if (kind === 'faq') submitFaq(form);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (els.modal.classList.contains('is-open')) closeModal();
      else setSidebar(false);
    }
  });

  els.menuBtn.addEventListener('click', () => setSidebar(!els.body.classList.contains('sidebar-open')));
  els.sidebarScrim.addEventListener('click', () => setSidebar(false));

  els.logoutBtn.addEventListener('click', async () => {
    els.logoutBtn.disabled = true;
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch (err) {
      // Sign out locally even if the server call fails.
    }
    window.location.href = '/admin/login';
  });

  function bindSearch(input, load) {
    let timer = 0;
    input.addEventListener('input', () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => load().catch((err) => toast(err.message, true)), 220);
    });
  }

  bindSearch(els.customerSearch, loadCustomers);
  bindSearch(els.accountSearch, loadAccounts);
  bindSearch(els.cardSearch, loadCards);
  bindSearch(els.txnSearch, loadTransactions);
  els.accountStatus.addEventListener('change', () => loadAccounts().catch((err) => toast(err.message, true)));
  els.txnStatus.addEventListener('change', () => loadTransactions().catch((err) => toast(err.message, true)));
  if (els.supportCategoryFilter) {
    els.supportCategoryFilter.addEventListener('change', () => {
      state.supportListSig = '';
      renderSupport();
    });
  }
  if (els.faqCategoryFilter) {
    els.faqCategoryFilter.addEventListener('change', renderFaqs);
  }

  window.addEventListener('hashchange', () => {
    const name = window.location.hash.replace('#', '');
    if (VIEWS[name] && name !== state.view) showView(name);
  });

  // Keep the inbox live while an administrator is signed in. This polling is
  // also what tells the customer app that customer care is online.
  let ticketTypingAt = 0;
  els.modalBody.addEventListener('input', (event) => {
    if (!state.openTicketId || event.target.name !== 'reply') return;
    const now = Date.now();
    if (now - ticketTypingAt < 1500) return;
    ticketTypingAt = now;
    api(`/api/admin/support/${state.openTicketId}/typing`, { method: 'POST' }).catch(() => {});
  });

  els.modalBody.addEventListener('change', (event) => {
    const target = event.target;
    if (target.id === 'ticketAttachment' && target.files && target.files[0]) {
      setTicketAttachment(target.files[0]);
      target.value = '';
    } else if (target.id === 'ticketMacroPick') {
      const macro = state.supportMacros.find((m) => String(m.id) === String(target.value));
      const area = els.modalBody.querySelector('textarea[name="reply"]');
      if (macro && area) {
        area.value = macro.body;
        area.focus({ preventScroll: true });
      }
    }
  });

  window.setInterval(() => {
    if (document.hidden) return;
    loadSupport({ quiet: true }).catch(() => {});
  }, 3500);

  // ------------------------------------------------------------------- boot

  async function boot() {
    let me;
    try {
      me = await api('/api/auth/me');
    } catch (err) {
      window.location.href = '/admin/login';
      return;
    }
    if (!me.user || me.user.role !== 'admin') {
      window.location.href = '/admin/login';
      return;
    }
    state.user = me.user;
    const name = me.user.name || 'Administrator';
    els.sidebarName.textContent = name;
    els.sidebarAvatar.textContent = initials(name);
    els.topAvatar.textContent = initials(name);

    try {
      const data = await api('/api/admin/customers');
      state.customers = data.customers || [];
    } catch (err) {
      // The overview request below reports the real problem.
    }

    const initial = window.location.hash.replace('#', '');
    showView(VIEWS[initial] ? initial : 'overview');
  }

  boot();
})();
