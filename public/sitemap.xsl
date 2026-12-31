<?xml version="1.0" encoding="UTF-8"?>
<xsl:stylesheet version="1.0"
  xmlns:xsl="http://www.w3.org/1999/XSL/Transform"
  xmlns:sitemap="http://www.sitemaps.org/schemas/sitemap/0.9">
  <xsl:output method="html" version="5.0" encoding="UTF-8" indent="yes"/>
  <xsl:template match="/">
    <html lang="en">
      <head>
        <meta charset="UTF-8"/>
        <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
        <title>PgHub Tamilnadu — XML Sitemap</title>
        <style>
          body { font-family: 'Segoe UI', system-ui, -apple-system, sans-serif; margin: 0; background: #f8fafc; color: #0f172a; }
          .wrap { max-width: 880px; margin: 36px auto; padding: 0 18px; }
          .card { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 24px; box-shadow: 0 2px 10px rgba(15,23,42,.05); }
          h1 { margin: 0 0 8px; font-size: 1.4rem; color: #1e3a8a; }
          p { margin: 0 0 18px; color: #475569; font-size: 0.94rem; }
          table { width: 100%; border-collapse: collapse; font-size: 0.92rem; }
          th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid #e2e8f0; }
          th { background: #f1f5f9; color: #334155; font-weight: 700; }
          a { color: #2563eb; text-decoration: none; font-weight: 600; }
          a:hover { text-decoration: underline; }
        </style>
      </head>
      <body>
        <div class="wrap">
          <div class="card">
            <h1>PgHub Tamilnadu — XML Sitemap</h1>
            <p>
              This XML sitemap is formatted for search engines and lists
              <strong><xsl:value-of select="count(sitemap:urlset/sitemap:url)"/></strong>
              indexable URLs for <a href="https://pghub.dgatech.website/">PgHub Tamilnadu</a>.
            </p>
            <table>
              <thead>
                <tr>
                  <th>URL</th>
                  <th>Last Modified</th>
                </tr>
              </thead>
              <tbody>
                <xsl:for-each select="sitemap:urlset/sitemap:url">
                  <tr>
                    <td>
                      <a href="{sitemap:loc}">
                        <xsl:value-of select="sitemap:loc"/>
                      </a>
                    </td>
                    <td>
                      <xsl:value-of select="sitemap:lastmod"/>
                    </td>
                  </tr>
                </xsl:for-each>
              </tbody>
            </table>
          </div>
        </div>
      </body>
    </html>
  </xsl:template>
</xsl:stylesheet>
