# Cross-tab editing

An open file is editable in one browser tab at a time. Other tabs can view it and acquire the lease after the original file tab closes or its lease expires.

The browser Web Locks API is used when it is available. Ownership is true only while that tab's lock callback is still running. When the callback returns, the lease drops ownership so another request can acquire the file.

When Web Locks are unavailable, an IndexedDB transaction serializes a conditional `localStorage` update. A tab writes its lease only if the stored record is still the snapshot it just read, so two tabs that both observed an empty lease cannot both commit. The committed lease lasts eight seconds and is renewed every two seconds. Hiding or closing the tab removes it immediately. If neither Web Locks nor IndexedDB is available, the editor reports coordination unavailable and relies on conditional saves.

Saves compare the editor's saved baseline with the current server content in the same mutation. If the content changed, the editor preserves the local buffer and displays the existing conflict controls. Saved changes are also announced to other tabs using BroadcastChannel or storage events. If browser storage is unavailable, conditional saves still detect conflicting changes.
