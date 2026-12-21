import { secrets } from 'base44:runtime';

function readSecret(name: string): string {
  try { return (secrets.get(name) || '').trim(); }
  catch { return ''; }
}

export function readBlogMigrationWebhookSecrets() {
  return {
    webhookUrl: readSecret('BLOG_MIGRATION_WEBHOOK_URL'),
    webhookToken: readSecret('BLOG_MIGRATION_WEBHOOK_TOKEN'),
  };
}
