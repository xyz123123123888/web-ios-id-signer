// MV3 service worker: the extension has no toolbar popup — clicking the
// action opens the signer page in a new tab.
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL('index.html') });
});
