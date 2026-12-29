import atexit
import os

from flask import Flask, request

from logged_sdk import LoggedClient

app = Flask(__name__)
logger = LoggedClient(
    os.environ["LOGGED_API_KEY"],
    environment=os.getenv("LOGGED_ENVIRONMENT", "production"),
)
atexit.register(logger.close)


@app.errorhandler(Exception)
def report_unhandled_exception(exception):
    logger.capture_exception(
        exception,
        url=request.url,
        pathname=request.path,
        metadata={"method": request.method},
    )
    return {"error": "Internal Server Error"}, 500
