const promptEl = document.querySelector('[data-agent-prompt]');
if (promptEl && promptEl.textContent && promptEl.textContent.includes('./install.md')) {
  const absoluteInstallUrl = new URL('./install.md', window.location.href).href;
  promptEl.textContent = promptEl.textContent.replace('./install.md', absoluteInstallUrl);
}

for (const button of document.querySelectorAll('[data-copy-button]')) {
  button.addEventListener('click', async () => {
    const targetId = button.getAttribute('data-copy-target');
    const target = targetId ? document.getElementById(targetId) : null;
    if (!target || !navigator.clipboard) return;

    const text = target.textContent ?? '';
    const original = button.textContent ?? 'Copy';
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = 'Copied';
      window.setTimeout(() => {
        button.textContent = original;
      }, 1500);
    } catch {
      button.textContent = 'Failed';
      window.setTimeout(() => {
        button.textContent = original;
      }, 1500);
    }
  });
}
