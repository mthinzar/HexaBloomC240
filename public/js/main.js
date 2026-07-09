// main.js - small progressive-enhancement behaviors
// (profile dropdown and modals are handled natively by Bootstrap's JS bundle)

document.addEventListener('DOMContentLoaded', () => {
  // Settings page: client-side tab switching
  const settingsTabs = document.querySelectorAll('.settings-tab-btn');
  if (settingsTabs.length) {
    settingsTabs.forEach(btn => {
      btn.addEventListener('click', () => {
        settingsTabs.forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        document.querySelectorAll('.settings-panel').forEach(panel => {
          panel.classList.toggle('d-none', panel.dataset.panel !== btn.dataset.tab);
        });
      });
    });
  }

  // Password strength meter
  document.querySelectorAll('.password-strength-input').forEach(input => {
    const meter = input.parentElement.querySelector('.password-strength-meter');
    if (!meter) return;
    const bar = meter.querySelector('span');
    const labels = ['Too weak', 'Weak', 'Okay', 'Good', 'Strong'];
    const colors = ['#f87171', '#f87171', '#fb923c', '#facc15', '#4ade80'];
    input.addEventListener('input', () => {
      const value = input.value;
      let score = 0;
      if (value.length >= 8) score++;
      if (/[a-z]/.test(value)) score++;
      if (/[A-Z]/.test(value)) score++;
      if (/\d/.test(value)) score++;
      if (/[^A-Za-z0-9]/.test(value)) score++;
      const pct = value ? (score / 5) * 100 : 0;
      bar.style.width = `${pct}%`;
      bar.style.background = colors[Math.max(score - 1, 0)];
      meter.dataset.label = value ? labels[Math.max(score - 1, 0)] : '';
    });
  });

  // Appearance tab: instant visual feedback when picking a theme option
  const themeOptions = document.querySelectorAll('.theme-option');
  if (themeOptions.length) {
    themeOptions.forEach(option => {
      option.addEventListener('click', () => {
        themeOptions.forEach(o => o.classList.remove('selected'));
        option.classList.add('selected');
      });
    });
  }

  // File upload modals: toggle folder-select mode and auto-fill the subject from the folder name
  document.querySelectorAll('.folder-upload-toggle').forEach(toggle => {
    const form = toggle.closest('form');
    if (!form) return;
    const fileInput = form.querySelector('.folder-upload-input');
    const subjectInput = form.querySelector('.folder-upload-subject');
    if (!fileInput) return;

    toggle.addEventListener('change', () => {
      if (toggle.checked) {
        fileInput.setAttribute('webkitdirectory', '');
        fileInput.setAttribute('directory', '');
      } else {
        fileInput.removeAttribute('webkitdirectory');
        fileInput.removeAttribute('directory');
      }
      fileInput.value = '';
    });

    if (subjectInput) {
      subjectInput.addEventListener('input', () => { subjectInput.dataset.manual = 'true'; });
      fileInput.addEventListener('change', () => {
        if (!toggle.checked || !fileInput.files.length || subjectInput.dataset.manual) return;
        const relativePath = fileInput.files[0].webkitRelativePath || '';
        const folderName = relativePath.split('/')[0];
        if (folderName) subjectInput.value = folderName;
      });
    }
  });

  // AceBot: quick prompts and suggestion chips fill the question input
  document.querySelectorAll('[data-fill-question]').forEach(el => {
    el.addEventListener('click', () => {
      const input = document.getElementById('acebotQuestion');
      if (!input) return;
      input.value = el.dataset.fillQuestion;
      input.closest('form').submit();
    });
  });
});
