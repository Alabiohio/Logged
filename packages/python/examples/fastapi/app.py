import os
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from logged_sdk import AsyncLoggedClient

logger = AsyncLoggedClient(
    os.environ["LOGGED_API_KEY"],
    environment=os.getenv("LOGGED_ENVIRONMENT", "production"),
)


@asynccontextmanager
async def lifespan(app: FastAPI):
    yield
    await logger.close()


app = FastAPI(lifespan=lifespan)


@app.exception_handler(Exception)
async def report_unhandled_exception(request: Request, exception: Exception):
    await logger.capture_exception(
        exception,
        url=str(request.url),
        pathname=request.url.path,
        metadata={"method": request.method},
    )
    return JSONResponse(status_code=500, content={"error": "Internal Server Error"})
