const VISIBILITIES = ['public', 'members', 'staff'];
function sanitizeContent(value) {
  // Keep the small set of formatting elements emitted by the article editor.
  return value.replace(/<(?!\/?(?:p|br|strong|b|em|i|u|s|ul|ol|li|h[1-6]|blockquote|a|img|figure|figcaption|table|thead|tbody|tr|th|td)\b)[^>]*>/gi, '')
    .replace(/\s(on\w+|style|srcset)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s(href|src)\s*=\s*("|')\s*(?!https:\/\/)[\s\S]*?\2/gi, '')
    .replace(/\s(href|src)\s*=\s*(?!["'])(?:javascript:|data:)[^\s>]*/gi, '');
}
function readerFilter(member = false) {
  return { status: 'published', visibility: { $in: member ? ['public', 'members'] : ['public'] } };
}
function safeResourceUrl(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password; }
  catch { return false; }
}
function articleInput(body = {}) {
  if (!body || typeof body !== 'object') {
    const error = new Error('Article data is required.'); error.status = 400; throw error;
  }
  const { title, category, content, visibility, status, resources = [] } = body;
  if (typeof title !== 'string' || !title.trim() || title.length > 200 ||
      typeof category !== 'string' || !category.trim() || category.length > 100 ||
      typeof content !== 'string' || !content.trim() || content.length > 50000 ||
      !VISIBILITIES.includes(visibility) || !['draft', 'published'].includes(status) ||
      !Array.isArray(resources) || resources.length > 20 || resources.some(r =>
        !r || typeof r.label !== 'string' || !r.label.trim() || r.label.length > 150 ||
        typeof r.url !== 'string' || r.url.length > 2000 || !safeResourceUrl(r.url) ||
        !['link', 'image'].includes(r.type))) {
    const error = new Error('Enter a title, category, content, valid visibility/status, and HTTPS resource links.');
    error.status = 400; throw error;
  }
  return { title: title.trim(), category: category.trim(), content: sanitizeContent(content.trim()), visibility, status,
    resources: resources.map(r => ({ label: r.label.trim(), url: r.url, type: r.type })) };
}
module.exports = { readerFilter, articleInput, safeResourceUrl };
