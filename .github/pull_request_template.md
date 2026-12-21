<!-- One plugin version per pull request. See CONTRIBUTING.md. -->

**Plugin:** `<id>` `<version>`

**What changed and why:**

**New permissions or network domains (and why):**

---

### Reviewer checklist

- [ ] The review build passed and its hash equals `sha256` in the file
- [ ] Source read at the exact `commit`, including the diff since the last verified version
- [ ] Every permission is needed, and any new one is explained
- [ ] Every network domain is needed, and any new one is explained
- [ ] No obfuscated or prebuilt code that is not built from source in the repo
- [ ] Nothing is downloaded and run at runtime, no hidden telemetry
- [ ] The build command only builds
- [ ] Changelog matches what the code does
- [ ] New plugin, new permission or new domain: a second maintainer has approved (first-party: one approval, after reading every permission in the warning box)
