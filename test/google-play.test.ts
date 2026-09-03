import assert from "node:assert/strict";
import test from "node:test";
import { GooglePlayClient } from "../src/google-play.js";

test("리뷰 페이지를 끝까지 읽고 사용자 댓글을 변환한다", async () => {
  const urls: string[] = [];
  const client = new GooglePlayClient(async (url) => {
    urls.push(url);
    if (urls.length === 1) {
      return {
        reviews: [{
          reviewId: "review/one",
          authorName: "홍길동",
          comments: [{
            userComment: {
              text: "좋아요",
              starRating: 5,
              reviewerLanguage: "ko",
              appVersionCode: 12,
              appVersionName: "1.2.0",
              lastModified: { seconds: "1756857600", nanos: 123_000_000 },
            },
          }],
        }],
        tokenPagination: { nextPageToken: "next token" },
      };
    }

    return {
      reviews: [{
        reviewId: "review-two",
        comments: [{
          userComment: {
            text: "괜찮아요",
            starRating: 4,
            lastModified: { seconds: "1756857601" },
          },
        }],
      }],
    };
  });

  const reviews = await client.listReviews("com.example.app");

  assert.equal(reviews.length, 2);
  assert.deepEqual(reviews[0], {
    packageName: "com.example.app",
    reviewId: "review/one",
    authorName: "홍길동",
    text: "좋아요",
    starRating: 5,
    reviewerLanguage: "ko",
    appVersionCode: 12,
    appVersionName: "1.2.0",
    lastModifiedAt: "2025-09-03T00:00:00.123Z",
  });
  assert.equal(reviews[1]?.authorName, "익명 사용자");
  assert.equal(new URL(urls[0]!).searchParams.get("maxResults"), "100");
  assert.equal(new URL(urls[1]!).searchParams.get("token"), "next token");
});

test("필수 필드가 잘못된 리뷰는 건너뛴다", async () => {
  const client = new GooglePlayClient(async () => ({
    reviews: [
      { reviewId: "no-comment", comments: [] },
      {
        reviewId: "bad-rating",
        comments: [{
          userComment: {
            text: "별점 오류",
            starRating: 8,
            lastModified: { seconds: "1756857600" },
          },
        }],
      },
      {
        reviewId: "bad-time",
        comments: [{
          userComment: {
            text: "시간 오류",
            starRating: 3,
            lastModified: { seconds: "not-a-number" },
          },
        }],
      },
    ],
  }));

  assert.deepEqual(await client.listReviews("com.example.app"), []);
});
