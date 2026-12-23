(() => {
  'use strict';

  const adminMode = window.location.pathname.indexOf('/admin') === 0;
  document.body.dataset.mode = adminMode ? 'admin' : 'customer';

  const eyebrow = document.getElementById('authEyebrow');
  const title = document.getElementById('authTitle');
  const sub = document.getElementById('authSub');
  const form = document.getElementById('loginForm');
  const email = form.querySelector('[name="email"]');
  const password = form.querySelector('[name="password"]');
  const errorEl = document.getElementById('authError');
  const noticeEl = document.getElementById('authNotice');
  const submit = document.getElementById('loginBtn');
  const reveal = document.getElementById('revealBtn');
  const revealIcon = document.getElementById('revealIcon');

  const signupRow = document.getElementById('signupRow');
  const forgotRow = document.getElementById('forgotRow');
  const forgotText = document.getElementById('forgotText');
  const forgotBtn = document.getElementById('forgotBtn');

  const recoverForm = document.getElementById('recoverForm');
  const recoverEmail = recoverForm.querySelector('[name="email"]');
  const recoverCode = recoverForm.querySelector('[name="code"]');
  const recoverPassword = recoverForm.querySelector('[name="newPassword"]');
  const recoverConfirm = recoverForm.querySelector('[name="confirm"]');
  const recoverError = document.getElementById('recoverError');
  const recoverSubmit = document.getElementById('recoverBtn');
  const recoverBack = document.getElementById('recoverBack');
  const recoverReveal = document.getElementById('recoverReveal');
  const recoverRevealIcon = document.getElementById('recoverRevealIcon');

  const customerCopy = {
    eyebrow: eyebrow ? eyebrow.textContent : '',
    title: title ? title.textContent : '',
    sub: sub ? sub.textContent : '',
  };
  const adminCopy = {
    title: 'Admin sign in',
    sub: 'Manage customers, accounts and transactions.',
  };
  const recoverCopy = {
    title: 'Reset admin password',
    sub: 'Use one of your single-use recovery codes to choose a new password.',
  };

  if (adminMode) {
    document.title = 'Admin sign in · Futurebank';
    if (eyebrow) eyebrow.textContent = 'Back office';
    if (title) title.textContent = adminCopy.title;
    if (sub) sub.textContent = adminCopy.sub;
    if (submit) submit.textContent = 'Sign in to back office';
    if (signupRow) signupRow.hidden = true;
    if (forgotText) forgotText.textContent = 'Forgot your password?';
    if (forgotBtn) {
      forgotBtn.hidden = false;
      forgotBtn.textContent = 'Use a recovery code';
    }
  }

  function showError(element, message) {
    if (!element) return;
    element.textContent = message;
    element.hidden = !message;
  }

  function passwordProblem(value) {
    if (value.length < 8) return 'Use at least 8 characters.';
    if (value.length > 128) return 'Use 128 characters or fewer.';
    if (value.toLowerCase() === value || value.toUpperCase() === value) {
      return 'Mix uppercase and lowercase letters.';
    }
    if (!/\d/.test(value)) return 'Add at least one number.';
    return '';
  }

  function bindReveal(button, input, icon) {
    if (!button || !input) return;
    button.addEventListener('click', () => {
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      button.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
      if (icon) icon.setAttribute('href', showing ? '#i-eye' : '#i-eye-off');
    });
  }

  bindReveal(reveal, password, revealIcon);
  bindReveal(recoverReveal, recoverPassword, recoverRevealIcon);

  const params = new URLSearchParams(window.location.search);
  if (params.get('reset') === '1' && adminMode && noticeEl) {
    noticeEl.textContent = 'Password reset. Sign in with your new password.';
    noticeEl.hidden = false;
    params.delete('reset');
    const query = params.toString();
    try {
      window.history.replaceState(null, '', window.location.pathname + (query ? `?${query}` : ''));
    } catch (err) {
      // Keep the notice even if the URL cannot be rewritten.
    }
  }

  function showRecover(show) {
    if (!recoverForm) return;
    recoverForm.hidden = !show;
    form.hidden = show;
    if (signupRow) signupRow.hidden = show || adminMode;
    if (forgotRow) forgotRow.hidden = show;
    showError(errorEl, '');
    showError(recoverError, '');
    if (show) {
      if (title) title.textContent = recoverCopy.title;
      if (sub) sub.textContent = recoverCopy.sub;
      if (!recoverEmail.value.trim()) recoverEmail.value = email.value.trim();
      const target = recoverEmail.value.trim() ? recoverCode : recoverEmail;
      if (target) target.focus();
    } else {
      if (title) title.textContent = adminMode ? adminCopy.title : customerCopy.title;
      if (sub) sub.textContent = adminMode ? adminCopy.sub : customerCopy.sub;
      if (email) email.focus();
    }
  }

  if (forgotBtn) {
    forgotBtn.addEventListener('click', () => showRecover(true));
  }
  if (recoverBack) {
    recoverBack.addEventListener('click', () => showRecover(false));
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    showError(errorEl, '');

    const emailValue = email.value.trim();
    const passwordValue = password.value;
    if (!emailValue || !passwordValue) {
      showError(errorEl, 'Enter your email and password.');
      (emailValue ? password : email).focus();
      return;
    }

    submit.disabled = true;
    const label = submit.textContent;
    submit.textContent = 'Signing in…';

    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: emailValue, password: passwordValue }),
      });
      let data = {};
      try {
        data = await response.json();
      } catch (err) {
        data = {};
      }
      if (!response.ok) {
        showError(errorEl, data.error || 'Sign in failed. Try again.');
        password.focus();
        password.select();
        return;
      }
      window.location.href = data.redirect || (adminMode ? '/admin' : '/');
    } catch (err) {
      showError(errorEl, 'Cannot reach the server. Check that it is running and try again.');
    } finally {
      submit.disabled = false;
      submit.textContent = label;
    }
  });

  recoverForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    showError(recoverError, '');

    const emailValue = recoverEmail.value.trim();
    const codeValue = recoverCode.value.trim();
    const next = recoverPassword.value;
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailValue)) {
      showError(recoverError, 'Enter your email address.');
      recoverEmail.focus();
      return;
    }
    if (!codeValue) {
      showError(recoverError, 'Enter one of your recovery codes.');
      recoverCode.focus();
      return;
    }
    const problem = passwordProblem(next);
    if (problem) {
      showError(recoverError, problem);
      recoverPassword.focus();
      return;
    }
    if (next !== recoverConfirm.value) {
      showError(recoverError, 'The new passwords do not match.');
      recoverConfirm.focus();
      return;
    }

    recoverSubmit.disabled = true;
    const label = recoverSubmit.textContent;
    recoverSubmit.textContent = 'Resetting password…';

    try {
      const response = await fetch('/api/auth/admin-recover', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: emailValue, code: codeValue, newPassword: next }),
      });
      let data = {};
      try {
        data = await response.json();
      } catch (err) {
        data = {};
      }
      if (!response.ok) {
        showError(recoverError, data.error || 'That email or recovery code is not valid.');
        recoverCode.focus();
        recoverCode.select();
        return;
      }
      const destination = new URL(data.redirect || '/admin/login', window.location.origin);
      destination.searchParams.set('reset', '1');
      window.location.href = destination.pathname + destination.search;
    } catch (err) {
      showError(recoverError, 'Cannot reach the server. Check that it is running and try again.');
    } finally {
      recoverSubmit.disabled = false;
      recoverSubmit.textContent = label;
    }
  });
})();
