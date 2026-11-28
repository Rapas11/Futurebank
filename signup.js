(() => {
  'use strict';

  const form = document.getElementById('signupForm');
  const name = form.querySelector('[name="name"]');
  const email = form.querySelector('[name="email"]');
  const phone = form.querySelector('[name="phone"]');
  const password = form.querySelector('[name="password"]');
  const confirm = form.querySelector('[name="confirm"]');
  const errorEl = document.getElementById('signupError');
  const submit = document.getElementById('signupBtn');
  const reveal = document.getElementById('signupReveal');
  const revealIcon = document.getElementById('signupRevealIcon');

  function showError(message) {
    errorEl.textContent = message;
    errorEl.hidden = !message;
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

  reveal.addEventListener('click', () => {
    const showing = password.type === 'text';
    password.type = showing ? 'password' : 'text';
    reveal.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
    revealIcon.setAttribute('href', showing ? '#i-eye' : '#i-eye-off');
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    showError('');

    const values = {
      name: name.value.trim(),
      email: email.value.trim(),
      phone: phone.value.trim(),
      password: password.value,
      language: window.FBi18n ? window.FBi18n.getLanguage() : 'en',
    };

    if (!values.name) {
      showError('Enter your full name.');
      name.focus();
      return;
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(values.email)) {
      showError('Enter a valid email address.');
      email.focus();
      return;
    }
    const problem = passwordProblem(values.password);
    if (problem) {
      showError(problem);
      password.focus();
      return;
    }
    if (values.password !== confirm.value) {
      showError('The passwords do not match.');
      confirm.focus();
      return;
    }

    submit.disabled = true;
    submit.textContent = 'Creating your profile…';

    try {
      const response = await fetch('/api/auth/register', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(values),
      });
      let data = {};
      try {
        data = await response.json();
      } catch (err) {
        data = {};
      }
      if (!response.ok) {
        showError(data.error || 'Could not create your profile. Try again.');
        return;
      }
      window.location.href = data.redirect || '/';
    } catch (err) {
      showError('Cannot reach the server. Try again in a moment.');
    } finally {
      submit.disabled = false;
      submit.textContent = 'Create my account';
    }
  });
})();
