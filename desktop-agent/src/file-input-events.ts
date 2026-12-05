// CDP `DOM.setFileInputFiles` already fires the input's own trusted `input` and `change`
// events when the file list changes (Puppeteer's uploadFile relies on this). Dispatching
// them again, or calling React's onChange directly, ran the page's handler two or three
// more times, so an uploader that appends (Flipkart SPF, seen live) attached every photo
// three times. Both browser adapters therefore watch for that native change and announce
// the files themselves only when it never came (e.g. the input already held those files).

/**
 * Run before `DOM.setFileInputFiles`. Returns false when no element matches the selector.
 * The window capture listener runs before any page listener, so a page that stops the
 * event cannot hide it.
 */
export function watchNativeFileChangeScript(selector: string): string {
  return `
    (() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const watch = { seen: false };
      const onChange = (event) => { if (event.target === el) watch.seen = true; };
      watch.off = () => {
        window.removeEventListener("change", onChange, true);
        if (window.__returnAppFileWatch === watch) delete window.__returnAppFileWatch;
      };
      window.addEventListener("change", onChange, true);
      window.__returnAppFileWatch = watch;
      // An adapter that gives up before announcing (no node, a CDP error) never calls off().
      setTimeout(watch.off, 30000);
      return true;
    })()
  `
}

/**
 * Run after `DOM.setFileInputFiles`. Returns "native" when the input's own change event
 * fired (nothing more is sent), "dispatched" when it did not and one input + change pair
 * was sent, or "empty" when the input holds no files to announce.
 */
export function announceFilesIfSilentScript(selector: string): string {
  return `
    (() => {
      const watch = window.__returnAppFileWatch;
      if (watch) watch.off();
      if (watch && watch.seen) return "native";
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || !el.files || !el.files.length) return "empty";
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return "dispatched";
    })()
  `
}
