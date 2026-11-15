"""Health endpoint tests."""

from fastapi.testclient import TestClient


def test_application_starts(client: TestClient) -> None:
    """The application can be initialized and serves requests."""
    response = client.get("/api/v1/health")

    assert response.status_code == 200


def test_health_endpoint_returns_ok(client: TestClient) -> None:
    """The health endpoint returns the expected status."""
    response = client.get("/api/v1/health")

    assert response.json() == {"status": "ok"}
