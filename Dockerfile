
FROM node:26-alpine

RUN apk add --no-cache \
    git \
    ffmpeg \
    libwebp-tools \
    python3 \
    make \
    g++

WORKDIR /rgnk

COPY . .

RUN mkdir -p temp

ENV TZ=Asia/Kolkata

RUN npm install -g --force yarn pm2

RUN yarn install

CMD ["npm", "start"]
