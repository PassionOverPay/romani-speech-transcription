# Rroma Translator Backend

## Prerequisites

- Python 3.12 or newer
- [`uv`](https://docs.astral.sh/uv/)

## Install dependencies

From this directory, create the virtual environment and install the project
with its development dependencies:

```powershell
uv sync
```

## Run the application

```powershell
uv run uvicorn app.main:app --reload
```

The health endpoint is available at
`http://127.0.0.1:8000/api/v1/health`.

## Run tests

```powershell
uv run pytest
```

## Run Ruff

Check formatting and linting:

```powershell
uv run ruff format --check .
uv run ruff check .
```

Apply formatting when needed:

```powershell
uv run ruff format .
```
