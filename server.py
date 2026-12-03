# Copilote Live — petit serveur local (127.0.0.1:8765).
#  - sert l'application (sans cache, pour toujours avoir la dernière version) ;
#  - mode local : relaie /stt vers whisper.cpp (whisper-server) et /ollama/* vers Ollama,
#    tous deux sur cette machine. Rien ne part sur Internet.
import http.server, os, urllib.request, urllib.error

PORT = int(os.environ.get('COPILOTE_PORT', 8765))
WHISPER = os.environ.get('COPILOTE_WHISPER', 'http://127.0.0.1:8178')
OLLAMA = os.environ.get('COPILOTE_OLLAMA', 'http://127.0.0.1:11434')
ALLOWED = {f'http://localhost:{PORT}', f'http://127.0.0.1:{PORT}'}

class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store, must-revalidate')
        super().end_headers()

    def log_message(self, *a): pass

    def do_GET(self):
        if self.path.startswith('/ollama/'): return self.proxy(OLLAMA + self.path[len('/ollama'):])
        return super().do_GET()

    def do_POST(self):
        # seules les pages servies ici peuvent utiliser les modèles locaux
        origin = self.headers.get('Origin')
        if origin and origin not in ALLOWED: return self.send_error(403)
        if self.path == '/stt': return self.proxy(WHISPER + '/inference')
        if self.path.startswith('/ollama/'): return self.proxy(OLLAMA + self.path[len('/ollama'):])
        self.send_error(404)

    def proxy(self, url):
        n = int(self.headers.get('Content-Length') or 0)
        body = self.rfile.read(n) if n else None
        req = urllib.request.Request(url, data=body, method=self.command)
        if self.headers.get('Content-Type'): req.add_header('Content-Type', self.headers['Content-Type'])
        try:
            up = urllib.request.urlopen(req, timeout=120)
        except urllib.error.HTTPError as e:
            up = e
        except Exception:
            return self.send_error(502, 'service local injoignable')
        self.send_response(up.status)
        self.send_header('Content-Type', up.headers.get('Content-Type', 'application/json'))
        self.end_headers()
        while True:                      # relaie au fil de l'eau (réponses en streaming)
            chunk = up.read1(4096) if hasattr(up, 'read1') else up.read(4096)
            if not chunk: break
            try: self.wfile.write(chunk); self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError): break
        up.close()

os.chdir(os.path.dirname(os.path.abspath(__file__)))
http.server.ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
