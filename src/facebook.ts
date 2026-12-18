
export interface FacebookPost {
  id: string;
  source: 'facebook';
  text: string;
  ocrText: string;
  captionText: string;
  timestamp: string;
  likeCount: number;
  commentCount: number;
  shareCount: number;
  url: string;
  mediaType: string;
  mediaUrl: string;
}

export interface FetchOptions {
  since?: string;
  until?: string;
}

/**
 * 驗證 Apify API Token 是否有效。
 * 使用 Apify 官方使用者資料 API。
 */
export async function validateApifyToken(
  token: string,
): Promise<void> {
  const cleanToken = token.trim();

  if (!cleanToken) {
    throw new Error('Apify Token 未設定');
  }

  const res = await fetch(
    'https://api.apify.com/v2/users/me',
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${cleanToken}`,
      },
      signal: AbortSignal.timeout(15000),
    },
  );

  if (!res.ok) {
    const responseText = await res.text().catch(() => '');

    if (res.status === 401) {
      throw new Error(
        'Apify Token 無效或已失效，請到 Apify 重新產生 Token，並重新儲存。',
      );
    }

    throw new Error(
      `Apify Token 驗證失敗：HTTP ${res.status} ${responseText.slice(0, 200)}`,
    );
  }
}

/**
 * 抓取 Facebook 粉絲專頁貼文。
 */
export async function fetchFacebookPosts(
  pageUrl: string,
  token: string,
  maxPosts = 3,
  options?: FetchOptions,
): Promise<FacebookPost[]> {
  const cleanToken = token.trim();

  if (!cleanToken) {
    throw new Error('Apify Token 未設定');
  }

  const actorId = 'apify~facebook-posts-scraper';

  const url =
    `https://api.apify.com/v2/acts/${actorId}/run-sync-get-dataset-items`;

  const body: Record<string, any> = {
    startUrls: [{ url: pageUrl }],
    resultsLimit: maxPosts,
    captionText: true,
  };

  if (options?.since) {
    body.onlyPostsNewerThan = options.since;
  }

  if (options?.until) {
    body.onlyPostsOlderThan = options.until;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cleanToken}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  });

  if (!res.ok) {
    const responseText = await res.text().catch(() => '');

    if (res.status === 401) {
      throw new Error(
        'Apify Facebook 抓取失敗：HTTP 401，Token 無效或沒有通過認證。',
      );
    }

    if (res.status === 403) {
      throw new Error(
        'Apify Facebook 抓取失敗：HTTP 403，請檢查帳號權限及 Actor 存取權限。',
      );
    }

    throw new Error(
      `Apify FB 請求失敗: ${res.status} ${responseText.slice(0, 500)}`,
    );
  }

  const raw = (await res.json()) as any[];

  return raw.map((item) => {
    const media = item.media?.[0];

    const ocrTexts = (item.media ?? [])
      .map((m: any) => m.ocrText ?? '')
      .filter((t: string) => t.length > 0);

    const captionTexts = (item.media ?? [])
      .map((m: any) => m.captionText ?? '')
      .filter((t: string) => t.length > 0);

    const captionText =
      captionTexts.join('\n') || item.captionText || '';

    return {
      id: `fb_${item.postId ?? item.id ?? ''}`,
      source: 'facebook' as const,
      text: item.text ?? item.message ?? '',
      ocrText: ocrTexts.join('\n'),
      captionText,
      timestamp: item.time ?? new Date().toISOString(),
      likeCount: item.likes ?? 0,
      commentCount: item.comments ?? 0,
      shareCount: item.shares ?? 0,
      url: item.url ?? '',
      mediaType: media?.__typename?.toLowerCase() ?? 'text',
      mediaUrl:
        media?.video_url ??
        media?.playable_url ??
        (media?.__typename?.toLowerCase() === 'video'
          ? media?.url
          : null) ??
        media?.thumbnail ??
        media?.photo_image?.uri ??
        '',
    };
  });
}
