---
'@cogitator-ai/rag': patch
---

`allowedRoots` of the `rag_ingest` tool now covers links inside a folder. A link to a file outside the allowed directories was refused as a source, but read when the tool was given the folder that holds it. Such a folder is now refused with the name of the link. To keep reading it, add the place the link leads to to `allowedRoots`.
