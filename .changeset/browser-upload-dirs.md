---
'@cogitator-ai/browser': minor
'@cogitator-ai/types': minor
'@cogitator-ai/channels': minor
---

`browser_upload_file` takes only files of the working directory, with symbolic links followed. A page could talk an agent into uploading any file the process can read, such as a private key.

To upload from other folders, name them in the new `uploadDirs` of `BrowserSession`, or in `capabilities.browser.uploadDirs` of an assistant:

```ts
new BrowserSession({ uploadDirs: ['/srv/reports'] });
```
