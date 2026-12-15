# ALNIVA social

Scheduled posting for the ALNIVA Etsy shop (personalized necklaces).

- `publish.mjs` publishes due, approved items from `queue.json` to Instagram (GitHub Actions, `publish.yml`).
- `tiktok-refill.mjs` hands pending videos from `tiktok-queue.json` to Buffer (`tiktok-refill.yml`).
- Tokens live only in repo Secrets (`IG_ACCESS_TOKEN`, `IG_USER_ID`, `BUFFER_API_KEY`, `BUFFER_TIKTOK_CHANNEL_ID`) — never in files.
- Media lives on Cloudinary. Times in the queues are UTC.
