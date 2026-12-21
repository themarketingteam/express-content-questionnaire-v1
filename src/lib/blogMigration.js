import { parse } from 'tldts';
import { createBlogMigrationValidator, DEFAULT_MAX_BLOGS as DEFAULT_COUNT } from '../../base44/shared/blogMigration.js';

export { BLOG_MIGRATION_QUESTION, DEFAULT_MAX_BLOGS, MAX_ADDITIONAL_BLOG_PAGES } from '../../base44/shared/blogMigration.js';
export const { normalizeBlogMigration, blogMigrationHomepageWarning } = createBlogMigrationValidator(parse);

export function readBlogMigrationDraft(value) {
  try { return normalizeBlogMigration(value, { allowIncomplete: true }); }
  catch {
    return value?.requested === true
      ? { requested: true, blogHomePageUrl: "", maxBlogs: DEFAULT_COUNT, additionalBlogPages: [] }
      : { requested: false };
  }
}

export function formatBlogMigration(value) {
  const migration = readBlogMigrationDraft(value);
  if (!migration.requested) return ["No"];
  return [
    "Yes",
    `Blog Page Link: ${migration.blogHomePageUrl || "Not provided"}`,
    `Number of blog posts: ${migration.maxBlogs || "Not provided"}`,
    ...migration.additionalBlogPages.map((row) => `${row.category || "Category not provided"}: ${row.path || "Link not provided"}`),
  ];
}
