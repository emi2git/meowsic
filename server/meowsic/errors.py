"""The error the score ops raise: FastAPI's HTTPException on the Mac server (so an endpoint answers it as before), a
stand-in with the same fields (status_code, detail) in the browser engine (Pyodide, web/js/engine/), which has no FastAPI."""
try:
    from fastapi import HTTPException
except ImportError:  # the browser engine
    class HTTPException(Exception):
        def __init__(self, status_code: int, detail=None, headers=None):
            super().__init__(detail)
            self.status_code, self.detail, self.headers = status_code, detail, headers

        def __repr__(self): return f'HTTPException({self.status_code}, {self.detail!r})'
