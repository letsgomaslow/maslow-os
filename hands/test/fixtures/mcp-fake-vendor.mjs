// Fake Canva and Miro MCP servers over loopback HTTP, for test/connectors-*.test.mjs
// (WAVE2.md §4.3). No network beyond 127.0.0.1. Importing this file starts nothing,
// so `node --test` running it as a script exits at once.
//
// The tool names are the vendors' published lists as checked on 2026-12-21:
// canva.dev/docs/mcp/verify-integration (marked *) plus names from Canva's MCP docs;
// developers.miro.com/docs/miro-mcp-tools (all 46 at the time).

import { createServer } from 'node:http';

export const CANVA_TOOLS = Object.freeze([
  'search-designs', 'get-design', 'get-design-content', 'get-design-pages', 'get-design-thumbnail', 'get-export-formats',
  'get-assets', 'list-folder-items', 'search-folders', 'list-comments', 'list-replies', 'list-brand-kits',
  'generate-design', 'create-design-from-candidate', 'create-folder', 'resize-design',
  'start-editing-transaction', 'perform-editing-operations', 'commit-editing-transaction', 'cancel-editing-transaction',
  'upload-asset-from-url', 'export-design', 'comment-on-design', 'reply-to-comment', 'move-item-to-folder',
  'import-design-from-url', 'resolve-shortlink',
]);

/** Expected default class of every Canva name (null = not offered until classed). */
export const CANVA_EXPECT = Object.freeze({
  'search-designs': 'read', 'get-design': 'read', 'get-design-content': 'read', 'get-design-pages': 'read',
  'get-design-thumbnail': 'read', 'get-export-formats': 'read', 'get-assets': 'read', 'list-folder-items': 'read',
  'search-folders': 'read', 'list-comments': 'read', 'list-replies': 'read', 'list-brand-kits': 'read',
  'generate-design': 'edit', 'create-design-from-candidate': 'edit', 'create-folder': 'edit', 'resize-design': 'edit',
  'start-editing-transaction': 'edit', 'perform-editing-operations': 'edit', 'commit-editing-transaction': 'edit',
  'cancel-editing-transaction': 'edit', 'upload-asset-from-url': 'edit',
  'export-design': 'send', 'comment-on-design': 'send', 'reply-to-comment': 'send', 'move-item-to-folder': 'send',
  'import-design-from-url': null, 'resolve-shortlink': null,
});

export const MIRO_TOOLS = Object.freeze([
  'canvas_create_from_svg', 'canvas_update_from_svg', 'canvas_read_as_svg', 'canvas_search',
  'canvas_get_canvas_composer_skill', 'canvas_load_format_skill', 'canvas_get_html_upload_url',
  'board_create', 'board_create_format', 'board_search_boards', 'content_search', 'board_show', 'board_get_space',
  'board_move', 'board_move_to_team', 'board_restore', 'board_update_metadata', 'content_item_list_roles',
  'board_share', 'board_role_update', 'space_share', 'space_role_update', 'space_create', 'space_list',
  'space_list_boards', 'space_list_children', 'space_update_metadata', 'section_create', 'section_update_metadata',
  'section_delete', 'blog_post_create', 'blog_post_list', 'blog_post_update', 'table_get_latest_update_history',
  'comment_list_comments', 'comment_create', 'comment_reply', 'comment_resolve', 'image_get_data', 'image_get_url',
  'image_get_upload_url', 'image_create', 'import-claude-design-from-url', 'user_who_am_i',
  'user_search_organization_users', 'get_brand_context',
]);

export const MIRO_EXPECT = Object.freeze({
  canvas_create_from_svg: 'edit', canvas_update_from_svg: 'edit', canvas_read_as_svg: 'read', canvas_search: 'read',
  canvas_get_canvas_composer_skill: 'read', canvas_load_format_skill: null, canvas_get_html_upload_url: 'block',
  board_create: 'edit', board_create_format: 'edit', board_search_boards: 'read', content_search: 'read',
  board_show: 'read', board_get_space: 'read', board_move: 'send', board_move_to_team: 'send', board_restore: 'edit',
  board_update_metadata: 'edit', content_item_list_roles: 'read', board_share: 'send', board_role_update: 'send',
  space_share: 'send', space_role_update: 'send', space_create: 'edit', space_list: 'read', space_list_boards: 'read',
  space_list_children: 'read', space_update_metadata: 'edit', section_create: 'edit', section_update_metadata: 'edit',
  section_delete: 'delete', blog_post_create: 'send', blog_post_list: 'read', blog_post_update: 'send',
  table_get_latest_update_history: 'read', comment_list_comments: 'read', comment_create: 'send', comment_reply: 'send',
  comment_resolve: 'send', image_get_data: 'read', image_get_url: 'read', image_get_upload_url: 'block',
  image_create: 'edit', 'import-claude-design-from-url': 'block', user_who_am_i: 'read',
  user_search_organization_users: 'read', get_brand_context: 'read',
});

const toolList = (names) => names.map((name) => ({
  name,
  description: `Fake ${name}.`,
  inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
}));

/**
 * Start the fake vendors. POST /canva and /miro take one JSON-RPC message.
 * @returns {Promise<{base:string, calls:object[], close:() => Promise<void>}>}
 */
export async function startFakeVendor() {
  const calls = [];
  const server = createServer((req, res) => {
    const vendor = new URL(req.url, 'http://x').pathname.replace(/^\//, '');
    const names = vendor === 'canva' ? CANVA_TOOLS : vendor === 'miro' ? MIRO_TOOLS : null;
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let m;
      try {
        m = JSON.parse(body);
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (!names) {
        res.writeHead(404).end();
        return;
      }
      calls.push({ vendor, method: m.method, params: m.params });
      if (m.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      let result;
      if (m.method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: `fake-${vendor}`, version: '1' } };
      else if (m.method === 'tools/list') result = { tools: toolList(names) };
      else if (m.method === 'tools/call') result = { content: [{ type: 'text', text: `${vendor} did ${m.params?.name}` }] };
      const out = result ? { jsonrpc: '2.0', id: m.id, result } : { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    calls,
    close: () => new Promise((r) => {
      server.closeAllConnections?.();
      server.close(() => r());
    }),
  };
}
