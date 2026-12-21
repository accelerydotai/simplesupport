// Copy to support.config.mjs, then replace the number, products and repositories.
// Only a trusted backend should receive agent access with these actions enabled.
export default {
  products: [
    {
      id: 'example',
      name: 'Example',
      supportEmail: process.env.SUPPORT_MAILBOX,
      ticket: { type: 'github', repository: 'your-org/private-support', label: 'example' },
      voice: {
        mode: 'ai',
        instructions: 'Ask what the customer tried and what happened. Collect the application version for rendering bugs.',
      },
      actions: ['set_support_contact', 'link_issue', 'get_issue', 'list_issue_comments', 'reply_by_email', 'update_issue'],
    },
    {
      id: 'studio',
      name: 'Studio',
      supportEmail: process.env.SUPPORT_MAILBOX,
      ticket: { type: 'github', repository: 'your-org/private-support', label: 'studio' },
      voice: { mode: 'ai' },
      actions: ['set_support_contact', 'link_issue', 'get_issue', 'list_issue_comments', 'reply_by_email', 'update_issue'],
    },
  ],
  numbers: { '+15550100100': ['example', 'studio'] },
  mailProductIds: ['example', 'studio'],
};
