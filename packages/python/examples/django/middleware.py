import atexit
import os

from logged_sdk import LoggedClient

logger = LoggedClient(
    os.environ["LOGGED_API_KEY"],
    environment=os.getenv("LOGGED_ENVIRONMENT", "production"),
)
atexit.register(logger.close)


class LoggedExceptionMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        return self.get_response(request)

    def process_exception(self, request, exception):
        logger.capture_exception(
            exception,
            url=request.build_absolute_uri(),
            pathname=request.path,
            metadata={"method": request.method},
        )
        return None
