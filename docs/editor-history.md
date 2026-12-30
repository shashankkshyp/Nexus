# Editor undo and redo history

Text editor history is stored in the browser's local storage per project and file. Up to 50 undo and redo groups are retained for seven days. The cache keeps at most 20 files and four million characters in total. Documents over 512,000 characters are excluded, and each serialized entry is limited to one million characters.

History is restored only when the current document exactly matches the cached document. Remote content changes and accepted conflicts clear the previous history. If browser storage is unavailable or full, editing continues with in-memory history.
