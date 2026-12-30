# Cross-tab editing

An open file is editable in one browser tab at a time. Other tabs can view it and acquire the lease after the original file tab closes. The browser Web Locks API is used when available. A local-storage lease with an eight-second expiry and two-second renewal is used as a fallback.

Saves compare the editor's saved baseline with the current server content in the same mutation. If the content changed, the editor preserves the local buffer and displays the existing conflict controls. Saved changes are also announced to other tabs using BroadcastChannel or storage events. If browser storage is unavailable, conditional saves still detect conflicting changes.
