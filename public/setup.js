(() => {
  'use strict';

  const form = document.getElementById('setupForm');
  const name = form.querySelector('[name="name"]');
  const email = form.querySelector('[name="email"]');
  const phone = form.querySelector('[name="phone"]');
  const password = form.querySelector('[name="password"]');
  const confirm = form.querySelector('[name="confirm"]');
  const errorEl = document.getElementById('setupError');
  const submit = document.getElementById('setupBtn');
  const reveal = document.getElementById('setupReveal');
  const revealIcon = document.getElementById('setupRevealIcon');

  const setupBlock = document.getElementById('setupBlock');
  const recoveryBlock = document.getElementById('recoveryBlock');
  const codesList = document.getElementById('recoveryCodes');
  const copyBtn = document.getElementById('copyCodesBtn');
  const downloadBtn = document.getElementById('downloadCodesBtn');
  const noticeEl = document.getElementById('recoveryNotice');
  const savedCheck = document.getElementById('savedCodesCheck');
  const continueBtn = document.getElementById('continueBtn');

  let recoveryCodes = [];
  let nextDestination = '/admin';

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

  function showNotice(message) {
    if (!noticeEl) return;
    noticeEl.textContent = message || '';
    noticeEl.hidden = !message;
  }

  function showRecoveryCodes(codes) {
    recoveryCodes = Array.isArray(codes) ? codes : [];
    if (!recoveryCodes.length) return false;
    codesList.innerHTML = recoveryCodes
      .map((code) => `<li><code>${String(code).replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
      })[c])}</code></li>`)
      .join('');
    setupBlock.hidden = true;
    recoveryBlock.hidden = false;
    showNotice('');
    savedCheck.checked = false;
    continueBtn.disabled = true;
    window.scrollTo(0, 0);
    return true;
  }

  async function copyCodes() {
    const text = recoveryCodes.join('\n');
    if (!text) return;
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
      showNotice('Recovery codes copied.');
    } catch (err) {
      showNotice('Could not copy automatically. Select the codes and copy them manually.');
    }
  }

  function downloadCodes() {
    if (!recoveryCodes.length) return;
    const content = [
      'Futurebank admin recovery codes',
      'Each code can be used once to reset the admin password.',
      'Keep these codes somewhere safe.',
      '',
      ...recoveryCodes,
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
    showNotice('Recovery codes downloaded.');
  }

  copyBtn.addEventListener('click', copyCodes);
  downloadBtn.addEventListener('click', downloadCodes);
  savedCheck.addEventListener('change', () => {
    continueBtn.disabled = !savedCheck.checked;
  });
  continueBtn.addEventListener('click', () => {
    if (!savedCheck.checked) return;
    continueBtn.disabled = true;
    window.location.href = nextDestination;
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    showError('');

    const values = {
      name: name.value.trim(),
      email: email.value.trim(),
      phone: phone.value.trim(),
      password: password.value,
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
    submit.textContent = 'Creating administrator…';

    try {
      const response = await fetch('/api/auth/setup-admin', {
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
        showError(data.error || 'Could not create the administrator account.');
        return;
      }
      nextDestination = data.redirect || '/admin';
      if (showRecoveryCodes(data.recoveryCodes)) return;
      window.location.href = nextDestination;
    } catch (err) {
      showError('Cannot reach the server. Try again in a moment.');
    } finally {
      submit.disabled = false;
      submit.textContent = 'Create administrator';
    }
  });
})();
