# Lab 5: you build these

`outboxRelay.js` and `lapseSweep.js` were removed on this branch. Port them from the
module 4 guide and compare with `lab-5-solution`. The offline tests in
`node-ts/test/atlas-triggers.test.ts` are their answer-key harness (they fail until
both functions exist and behave).

Remember what the dry run taught: the linked data source name is project-specific
(check the trigger template, e.g. `pru`), the config is inline (`DEFAULTS`, App
Services Values are end-of-life), and the runtime has no BSON globals.

