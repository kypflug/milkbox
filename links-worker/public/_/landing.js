// mb.direct's one script: Copy on a text link's page, and a file page's
// preview. Without it (or without clipboard access) the Copy button stays
// hidden and the text can still be selected.
for (const button of document.querySelectorAll('[data-copy]')) {
  const target = document.getElementById(button.dataset.copy);
  if (!target || !navigator.clipboard) continue;
  button.hidden = false;
  let reset;
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(target.innerText);
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Couldn’t copy';
    }
    clearTimeout(reset);
    reset = setTimeout(() => {
      button.textContent = 'Copy';
    }, 1600);
  });
}

// An image's preview comes from OneDrive, which now and then answers an
// error that a second try gets past. It's tried once more, then hidden: the
// file's tile below it stays either way.
for (const image of document.querySelectorAll('img[data-preview-src]')) {
  const figure = image.closest('[data-preview]');
  let retried = false;
  const failed = () => {
    if (!retried) {
      retried = true;
      // Setting src again, even to the same address, loads it again.
      setTimeout(() => {
        image.src = image.dataset.previewSrc;
      }, 1000);
      return;
    }
    if (figure) figure.hidden = true;
  };
  image.addEventListener('error', failed);
  image.addEventListener('load', () => figure?.classList.add('lp-preview-loaded'));
  // It may have failed (or loaded) before this script ran.
  if (image.complete) {
    if (image.naturalWidth === 0) failed();
    else figure?.classList.add('lp-preview-loaded');
  }
}
