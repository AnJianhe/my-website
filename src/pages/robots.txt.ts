import type { APIRoute } from "astro";

const base = import.meta.env.SITE;

const robotsTxt = `
User-agent: *
Disallow: /_astro/
Disallow: /_stats
Disallow: /admin
Disallow: /write
Disallow: /api/

Sitemap: ${new URL("sitemap-index.xml", base).href}
Sitemap: ${new URL("sitemap-dynamic.xml", base).href}
`.trim();

export const GET: APIRoute = () => {
	return new Response(robotsTxt, {
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
		},
	});
};
