// lib/hostedLinks.ts
export function extractHostedLinks(text: string): string[] {
  if (!text) return [];
  const urlRe =
    /\bhttps?:\/\/[^\s)]+/gi; // basic, good enough for resumes
  const hostAllow = [
    "vercel.app",
    "netlify.app",
    "render.com",
    "onrender.com",
    "railway.app",
    "fly.io",
    "herokuapp.com",
    "cloudflarepages.dev",
    "cloudfront.net",
    "github.io",
    "firebaseapp.com",
    "appspot.com",
    "azurewebsites.net",
    "glitch.me",
    "medium.com",
  ];
  const urls = (text.match(urlRe) || []).map(u => u.replace(/[),.;]+$/, "")); // trim trailing punct
  return Array.from(
    new Set(
      urls.filter(u => {
        try {
          const h = new URL(u).hostname.toLowerCase();
          return hostAllow.some(allow => h.endsWith(allow));
        } catch {
          return false;
        }
      })
    )
  );
}
