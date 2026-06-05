FROM node:20-slim

WORKDIR /app

# Copy package files and install only production dependencies
COPY package*.json ./
RUN npm ci --omit=dev

# Copy all source files
COPY . .

# Create a data directory for persistent configuration
RUN mkdir -p /data

EXPOSE 3010 3011

CMD ["node", "server.js"]
