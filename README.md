# Noodle Nights Verification Portal

A privacy-first age verification system for Noodle Nights. You upload a photo of your ID and a staff member checks your date of birth. The portal gives one authorised staff session a single opportunity to open the image.

[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

> Looking for full technical documentation? See [TECHNICAL.md](TECHNICAL.md).

---

## What is this?

When you want to attend certain Noodle Nights events, you need to prove you are old enough. This portal lets you do that **without handing your ID to anyone in person** and without us keeping a copy of it.

Before uploading, cover details that staff do not need. Keep your date of birth visible. A staff member looks at the image, clicks **Done** to close the viewer and records that the review took place.

---

## What happens to your ID photo?

- The portal processes your photo in memory, removes metadata and keeps a JPEG copy for review. The application does not save images to files or a database.
- Unclaimed photos expire after 24 hours. Claiming a photo shortens the remaining window to at most 15 minutes.
- The server removes the image from the review queue when it sends it and overwrites its image buffer after the transfer. It retains a completion timestamp for one hour after **Done**.
- The portal cannot prevent screenshots or guarantee erasure of every copy made by a browser, device or network service.

---

## How do I get verified?

1. Go to the verification portal and upload a clear photo of your photo ID (passport, driver's licence, etc.).
2. You will receive a **verification code**. Anyone with this code can check the review status.
3. Send the code privately to a trusted Noodle Nights staff member via Discord DM. Never send the photo in a DM.
4. The staff member will look up your code, check your date of birth, and mark you as verified.
5. That is it — your document is deleted immediately.

You do **not** need a Discord account to submit your ID. Only staff use Discord to log in.

---

## Who can see my ID?

Only Noodle Nights staff who:
- Are members of the official Noodle Nights Discord server, **and**
- Hold the specific verified staff role.

Staff log in using Discord — there is no separate password. They can only look up a document if they have your specific verification code. They cannot browse through everyone's submissions.

Looking up the code reserves the document for that staff session. The portal checks Discord membership and role again before sending the photo. **The server sends the image only once.** If the connection fails or the session ends, you may need to upload again.

---

## Can I see the code behind this?

Yes — this entire project is open source. You can read every line of the server, the web pages, and the configuration files in this repository.

The original server setup is recorded below. See [the deployment guide](TECHNICAL.md#production-deployment) for the current configuration.

**[Watch the server setup recording on asciinema →](https://asciinema.org/a/5VwWwCQrrXKWWhZB)**

---

## License

MIT © Noodle Nights

