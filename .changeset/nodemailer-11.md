---
'@cogitator-ai/core': patch
'@cogitator-ai/channels': patch
'create-cogitator-app': patch
---

Allow `nodemailer` 11 for `sendEmail` and the email channel. New projects of `create-cogitator-app` with the email channel start on it. Version 11 refuses a sender or recipient that is not an address as a whole, instead of sending to what looks like one in it.
