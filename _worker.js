export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/hf-proxy/')) {
      const targetPath = url.pathname.replace(/^\/hf-proxy\//, '');
      const targetUrl = `https://huggingface.co/${targetPath}${url.search}`;
      const upstream = await fetch(targetUrl, {
        method: request.method,
        headers: { 'User-Agent': 'PinCut-Proxy' },
      });
      const headers = new Headers(upstream.headers);
      headers.set('Access-Control-Allow-Origin', '*');
      headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers });
      }
      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers,
      });
    }
    return env.ASSETS ? env.ASSETS.fetch(request) : fetch(request);
  },
};
