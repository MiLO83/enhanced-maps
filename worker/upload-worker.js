// Cloudflare Worker for mGBA-js Community Map Uploads
// Handles authenticated uploads and creates GitHub PRs automatically

// Environment variables (set in Cloudflare dashboard):
// - GITHUB_TOKEN: Fine-grained PAT with repo access
// - GITHUB_REPO: "MiLO83/enhanced-maps"

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

export default {
  async fetch(request, env) {
    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    try {
      if (url.pathname === '/upload') {
        return await handleUpload(request, env);
      } else if (url.pathname === '/status') {
        return new Response(JSON.stringify({ status: 'ok', repo: env.GITHUB_REPO }), {
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
        });
      }

      return new Response('Not found', { status: 404, headers: CORS_HEADERS });
    } catch (error) {
      console.error('Worker error:', error);
      return new Response(JSON.stringify({ error: error.message }), {
        status: 500,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    }
  }
};

async function handleUpload(request, env) {
  const data = await request.json();

  const {
    gameCode,
    setName,
    prompt,
    style,
    author,
    maps  // Array of { id, name, data (base64), width, height }
  } = data;

  if (!gameCode || !setName || !maps || maps.length === 0) {
    return new Response(JSON.stringify({ error: 'Missing required fields' }), {
      status: 400,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
    });
  }

  // Generate unique set ID
  const setId = `${gameCode}_${style || 'custom'}_${Date.now().toString(36)}`;
  const branchName = `upload/${setId}`;

  const github = new GitHubAPI(env.GITHUB_TOKEN, env.GITHUB_REPO || 'MiLO83/enhanced-maps');

  // 1. Get the default branch SHA
  const masterRef = await github.getRef('heads/master');
  const baseSha = masterRef.object.sha;

  // 2. Create a new branch
  await github.createRef(`refs/heads/${branchName}`, baseSha);

  // 3. Upload all map files
  const uploadedMaps = [];
  for (const map of maps) {
    const filename = `sets/${setId}/${map.id}.webp`;
    await github.createOrUpdateFile(
      filename,
      map.data,  // base64
      `Add ${map.name} for ${setName}`,
      branchName
    );
    uploadedMaps.push({
      id: map.id,
      name: map.name,
      filename: `${map.id}.webp`,
      width: map.width,
      height: map.height,
      url: `https://raw.githubusercontent.com/${env.GITHUB_REPO || 'MiLO83/enhanced-maps'}/${branchName}/sets/${setId}/${map.id}.webp`
    });
  }

  // 4. Create metadata.json
  const metadata = {
    id: setId,
    gameCode,
    name: setName,
    prompt: prompt || '',
    style: style || 'custom',
    author: author || 'Anonymous',
    version: 1,
    createdAt: new Date().toISOString(),
    maps: uploadedMaps
  };

  await github.createOrUpdateFile(
    `sets/${setId}/metadata.json`,
    btoa(JSON.stringify(metadata, null, 2)),
    `Add metadata for ${setName}`,
    branchName
  );

  // 5. Update manifest.json
  const manifestContent = await github.getFileContent('manifest.json', 'master');
  const manifest = JSON.parse(atob(manifestContent.content));

  // Add new set to manifest
  manifest.sets.push({
    id: setId,
    gameCode,
    name: setName,
    prompt: prompt || '',
    style: style || 'custom',
    styleName: setName,
    styleDescription: prompt || 'Community contributed map set',
    author: author || 'Anonymous',
    version: 1,
    previewUrl: `https://raw.githubusercontent.com/${env.GITHUB_REPO || 'MiLO83/enhanced-maps'}/master/sets/${setId}/preview.webp`,
    maps: uploadedMaps.map(m => ({
      ...m,
      url: `https://raw.githubusercontent.com/${env.GITHUB_REPO || 'MiLO83/enhanced-maps'}/master/sets/${setId}/${m.filename}`
    }))
  });

  manifest.lastUpdated = new Date().toISOString();

  await github.createOrUpdateFile(
    'manifest.json',
    btoa(JSON.stringify(manifest, null, 2)),
    `Add ${setName} to manifest`,
    branchName
  );

  // 6. Create Pull Request
  const pr = await github.createPullRequest({
    title: `[Community Upload] ${setName} for ${gameCode}`,
    body: `## New Map Set Upload

**Game:** ${gameCode}
**Set Name:** ${setName}
**Style:** ${style || 'custom'}
**Author:** ${author || 'Anonymous'}
**Maps:** ${maps.length}

### Prompt/Description
${prompt || 'No description provided'}

---
*Automatically uploaded via mGBA-js Community System*`,
    head: branchName,
    base: 'master'
  });

  return new Response(JSON.stringify({
    success: true,
    setId,
    prUrl: pr.html_url,
    prNumber: pr.number,
    message: `Created PR #${pr.number} - awaiting review`
  }), {
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
  });
}

// Simple GitHub API wrapper
class GitHubAPI {
  constructor(token, repo) {
    this.token = token;
    this.repo = repo;
    this.baseUrl = `https://api.github.com/repos/${repo}`;
  }

  async request(path, options = {}) {
    const url = path.startsWith('http') ? path : `${this.baseUrl}${path}`;
    const response = await fetch(url, {
      ...options,
      headers: {
        'Authorization': `Bearer ${this.token}`,
        'Accept': 'application/vnd.github.v3+json',
        'Content-Type': 'application/json',
        'User-Agent': 'mGBA-js-Community-Upload',
        ...options.headers
      }
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`GitHub API error: ${response.status} - ${error}`);
    }

    return response.json();
  }

  async getRef(ref) {
    return this.request(`/git/ref/${ref}`);
  }

  async createRef(ref, sha) {
    return this.request('/git/refs', {
      method: 'POST',
      body: JSON.stringify({ ref, sha })
    });
  }

  async getFileContent(path, ref = 'master') {
    return this.request(`/contents/${path}?ref=${ref}`);
  }

  async createOrUpdateFile(path, contentBase64, message, branch) {
    // Check if file exists
    let sha;
    try {
      const existing = await this.request(`/contents/${path}?ref=${branch}`);
      sha = existing.sha;
    } catch (e) {
      // File doesn't exist, that's fine
    }

    return this.request(`/contents/${path}`, {
      method: 'PUT',
      body: JSON.stringify({
        message,
        content: contentBase64,
        branch,
        ...(sha ? { sha } : {})
      })
    });
  }

  async createPullRequest({ title, body, head, base }) {
    return this.request('/pulls', {
      method: 'POST',
      body: JSON.stringify({ title, body, head, base })
    });
  }
}
