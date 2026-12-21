import { parse } from 'npm:tldts@7.6.10';
import { createBlogMigrationValidator } from './blogMigration.js';

export const { normalizeBlogMigration } = createBlogMigrationValidator(parse);
