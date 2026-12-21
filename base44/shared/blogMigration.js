export const BLOG_MIGRATION_QUESTION = 'Would you like us to migrate your previous site’s blog posts?';
export const DEFAULT_MAX_BLOGS = 200;
export const MAX_ADDITIONAL_BLOG_PAGES = 20;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

const invalidUrlCharacters = /[\\\s\u0000-\u001f\u007f]/u;
const hostLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function parsePublicBlogUrl(input, parseDomain, defaultProtocol = 'https:') {
  const value = text(input);
  const message = 'Enter a full blog link, such as example.com/blog.';
  if (!value || value.length > 2048 || value.startsWith('/') || invalidUrlCharacters.test(value)) {
    throw new Error(message);
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
  if (withScheme && !/^https?:\/\/[^/]/i.test(value)) throw new Error(message);

  let url;
  try {
    url = new URL(withScheme ? value : defaultProtocol + '//' + value);
  } catch {
    throw new Error(message);
  }

  const host = url.hostname.toLowerCase();
  const domain = parseDomain(host, { allowPrivateDomains: true });
  if (!domain.domain || !(domain.isIcann || domain.isPrivate) || domain.isIp || url.username || url.password || url.port ||
      host.length > 253 || !host.split('.').every((label) => hostLabel.test(label))) {
    throw new Error('Enter an HTTP or HTTPS link with a public domain, such as example.com/blog.');
  }
  const pathname = url.pathname.replace(/\/+$/u, '');
  const canonical = url.origin + pathname + url.search + url.hash;
  if (canonical.length > 2048) throw new Error('Blog links must be no longer than 2,048 characters.');
  return { url, canonical, domain };
}

function normalizeCategory(value) {
  const category = text(value).toLowerCase();
  if (!/^(?=.*[a-z0-9])[a-z0-9-]{1,64}$/.test(category)) {
    throw new Error('Enter a category of 1–64 letters, numbers or hyphens.');
  }
  return category;
}

function normalizeAdditionalPath(value, primary, parseDomain) {
  const input = text(value);
  if (!input || input.length > 2048 || /[?#]/u.test(input)) {
    throw new Error('Enter a blog page link or path, without a query or fragment.');
  }
  // Check the path as entered before URL parsing can remove traversal segments.
  let decoded = input.replace(/^(?:[a-z][a-z0-9+.-]*:\/\/)?[^/]+(?=\/|$)/i, '');
  for (let index = 0; index < 4; index += 1) {
    if (decoded.startsWith('//') || invalidUrlCharacters.test(decoded) ||
        decoded.split('/').some((segment) => segment === '.' || segment === '..')) {
      throw new Error('Enter a blog page path without spaces or traversal segments.');
    }
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      break;
    }
  }
  if (invalidUrlCharacters.test(input)) throw new Error('Enter a blog page link or path without spaces.');
  if (input.startsWith('/')) return input.replace(/\/+$/u, '') || '/';
  const { url } = parsePublicBlogUrl(input, parseDomain, primary.url.protocol);
  if (url.origin !== primary.url.origin) throw new Error('Additional blog pages must be on the same site as the primary blog link.');
  return url.pathname.replace(/\/+$/u, '') || '/';
}

export function createBlogMigrationValidator(parseDomain) {
  function blogMigrationHomepageWarning(input) {
    try {
      const { url, domain } = parsePublicBlogUrl(input, parseDomain);
      const homepage = url.pathname === '/' && !url.search && !url.hash;
      return homepage && (url.hostname === domain.domain || url.hostname === 'www.' + domain.domain)
        ? 'This appears to be your site’s home page. If your blog has a separate page, enter that link.'
        : '';
    } catch {
      return '';
    }
  }

  function normalizeBlogMigration(raw, { allowIncomplete = false } = {}) {
    if (raw == null || raw?.requested === false) return { requested: false };
    if (raw?.requested !== true) throw new Error('Choose Yes or No for blog migration.');
    const rows = raw.additionalBlogPages ?? [];
    if (!Array.isArray(rows) || rows.length > MAX_ADDITIONAL_BLOG_PAGES) {
      throw new Error('Add at most 20 additional blog pages.');
    }

    const rawLink = text(raw.blogHomePageUrl);
    const rawCount = raw.maxBlogs;
    if (allowIncomplete) {
      return {
        requested: true,
        blogHomePageUrl: rawLink.slice(0, 2048),
        maxBlogs: typeof rawCount === 'number' ? rawCount : text(rawCount).slice(0, 8),
        additionalBlogPages: rows.map((row) => ({
          path: text(row?.path ?? row?.url).slice(0, 2048),
          category: text(row?.category).slice(0, 64)
        }))
      };
    }

    const primary = parsePublicBlogUrl(rawLink, parseDomain);
    const maxBlogs = typeof rawCount === 'number' ? rawCount : typeof rawCount === 'string' && /^\d+$/u.test(rawCount) ? Number(rawCount) : NaN;
    if (!Number.isInteger(maxBlogs) || maxBlogs < 1 || maxBlogs > 800) {
      throw new Error('Enter a whole number from 1 to 800 for the number of blog posts.');
    }
    const additionalBlogPages = rows.map((row, index) => {
      try {
        return {
          path: normalizeAdditionalPath(row?.path ?? row?.url, primary, parseDomain),
          category: normalizeCategory(row?.category)
        };
      } catch (error) {
        throw new Error('Additional blog page ' + (index + 1) + '. ' + error.message);
      }
    });

    return { requested: true, blogHomePageUrl: primary.canonical, maxBlogs, additionalBlogPages };
  }

  return { normalizeBlogMigration, blogMigrationHomepageWarning };
}
