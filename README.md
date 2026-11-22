# Prep404 Analytics, Streaks, Notifications & Telemetry Service (`prep404-analytics-notify-service`)

Standalone Prep404 microservice running on port `4045` behind `prep404-gateway` (`:4040`).

## Local Development
```bash
cp .env.example .env
npm install
npm run dev
```

## Production Build & Docker
```bash
npm run build
docker build -t prep404-analytics-notify-service:latest .
```

## Health Check
`GET http://localhost:4045/health`
