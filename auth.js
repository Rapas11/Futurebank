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
  const submit = document.getElementById('loginBtn');
  const reveal = document.getElementById('revealBtn');
  const revealIcon = document.getElementById('revealIcon');

  if (adminMode) {
    document.title = 'Back office sign in · Futurebank';
    eyebrow.textContent = 'Back office';
    title.textContent = 'Admin sign in';
    sub.textContent = 'Manage customers, accounts and transactions.';
    submit.textContent = 'Sign in to back office';
    const signupRow = document.getElementById('signupRow');
    if (signupRow) signupRow.hidden = true;
    const forgotRow = document.getElementById('forgotRow');
    if (forgotRow) forgotRow.textContent = 'Forgot your password? Ask a system administrator to reset it.';
  }

  function showError(message) {
    errorEl.textContent = message;
    errorEl.hidden = !message;
  }

  reveal.addEventListener('click', () => {
    const showing = password.type === 'text';
    password.type = showing ? 'password' : 'text';
    reveal.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
    revealIcon.setAttribute('href', showing ? '#i-eye' : '#i-eye-off');
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    showError('');

    const emailValue = email.value.trim();
    const passwordValue = password.value;
    if (!emailValue || !passwordValue) {
      showError('Enter your email and password.');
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
        showError(data.error || 'Sign in failed. Try again.');
        password.focus();
        password.select();
        return;
      }
      window.location.href = data.redirect || (adminMode ? '/admin' : '/');
    } catch (err) {
      showError('Cannot reach the server. Check that it is running and try again.');
    } finally {
      submit.disabled = false;
      submit.textContent = label;
    }
  });
})();
