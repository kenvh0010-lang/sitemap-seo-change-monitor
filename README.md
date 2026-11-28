# Sitemap SEO Change Monitor

Apify Store Pay-Per-Event actor that tracks XML sitemaps and `robots.txt` sitemap indexes for new URLs, removed URLs, and `lastmod` timestamp updates.

## What it does

- Reads public HTTPS `sitemap.xml`, sitemap indexes, or `robots.txt` files with SSRF validation.
- Compares every run against the previous Key-Value Store snapshot for that site.
- Pushes one structured item per change (`added`, `updated`, `removed`) via the `sitemap-change` event tag.

## Local test

```bash
node --test test/actor.test.mjs
```
