# Optional: for hosts that run Docker images (for example Fly.io). Most hosts do not need this file.
FROM node:20-alpine
WORKDIR /app
COPY . .
ENV ONLINE=1
ENV PORT=8080
EXPOSE 8080
CMD ["node", "server.js", "--online"]
