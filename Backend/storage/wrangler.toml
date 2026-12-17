# ORO-CONNECT Storage API (R2) — AAA waliin wal-bira qabameera (Firebase projectId, origins)
# Deploy: wrangler deploy   (wrangler >= 4)
name = "oro-connect-storage"
main = "src/index.js"
compatibility_date = "2026-01-01"
workers_dev = true   # AAA: https://oro-connect-storage.<account>.workers.dev (CSP connect-src dabali)

# Custom domain yoo qabaatte (filatamaa):
# routes = [{ pattern = "storage.YOUR-DOMAIN.com", custom_domain = true }]

[observability]
enabled = true

[vars]
FIREBASE_PROJECT_ID = "project-c7ebd36d-6b2a-4536-969"   # AAA firebaseConfig.projectId waliin mirkaneeffameera
# BARBAACHISAA: oro-public-media irratti R2 custom domain (CDN) kaa'ii asitti galchi. Duwwaa/YOUR-DOMAIN yoo ta'e upload ni kufa.
PUBLIC_CDN_BASE = "https://media.YOUR-DOMAIN.com"
ALLOWED_ORIGINS = "https://oro-connect-1-d6845.web.app,https://oro-connect-1-d6845.firebaseapp.com,https://project-c7ebd36d-6b2a-4536-969.web.app,https://project-c7ebd36d-6b2a-4536-969.firebaseapp.com"
STORAGE_ALERT_GB = "80"

[[r2_buckets]]
binding = "PUBLIC"
bucket_name = "oro-public-media"

[[r2_buckets]]
binding = "PRIVATE"
bucket_name = "oro-private-media"

[[r2_buckets]]
binding = "BACKUP"
bucket_name = "oro-backups"

# Rate limiting (period: 10 ykn 60 qofa). namespace_id account keessatti worker hundaaf adda ta'uu qaba.
[[ratelimits]]
name = "RATE_LIMITER"      # upload / multipart create / complete
namespace_id = "3001"
simple = { limit = 30, period = 60 }

[[ratelimits]]
name = "PART_LIMITER"      # multipart part (8 MB hundi)
namespace_id = "3002"
simple = { limit = 120, period = 60 }

[[ratelimits]]
name = "DOWNLOAD_LIMITER"  # private chat media
namespace_id = "3003"
simple = { limit = 300, period = 60 }

# "0 * * * *"  = backup (sa'aatii hundaa) · "15 3 * * *" = storage usage alert (guyyaa tokko)
[triggers]
crons = ["0 * * * *", "15 3 * * *"]

# Secret (filatamaa): wrangler secret put ALERT_WEBHOOK   (Slack/Telegram/Discord webhook URL)
# R2 lifecycle (dashboard/wrangler): oro-public-media + oro-private-media irratti "abort incomplete multipart uploads after 1 day"
