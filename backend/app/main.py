"""FastAPI application entry point."""

from fastapi import FastAPI

from app.api.router import api_router


def create_app() -> FastAPI:
    """Create and configure the FastAPI application."""
    application = FastAPI(
        title="Rroma Translator API",
        version="0.1.0",
    )
    application.include_router(api_router)
    return application


app = create_app()
