const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const { detectAndResolveFacets } = require('./bluesky-richtext.cjs');

// Upload image to Twitter
async function uploadImageToTwitter(client, imageUrl) {
  return new Promise((resolve, reject) => {
    const protocol = imageUrl.startsWith('https:') ? https : http;
    
    const req = protocol.get(imageUrl, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`Failed to fetch image: ${res.statusCode}`));
        return;
      }
      
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', async () => {
        try {
          const buffer = Buffer.concat(chunks);
          const mediaUpload = await client.v1.uploadMedia(buffer, { mimeType: res.headers['content-type'] || 'image/jpeg' });
          resolve(mediaUpload);
        } catch (error) {
          reject(error);
        }
      });
    });
    
    req.on('error', reject);
    req.setTimeout(10000, () => {
      req.destroy();
      reject(new Error('Image request timeout'));
    });
  });
}

// Twitter API v2 client
async function postToTwitter(content, imageUrl = null) {
  const { TwitterApi } = await import('twitter-api-v2');
  
  const client = new TwitterApi({
    appKey: process.env.TWITTER_API_KEY,
    appSecret: process.env.TWITTER_API_SECRET,
    accessToken: process.env.TWITTER_ACCESS_TOKEN,
    accessSecret: process.env.TWITTER_ACCESS_TOKEN_SECRET,
  });

  try {
    let mediaIds = [];
    
    // Upload image if provided
    if (imageUrl) {
      try {
        const mediaUpload = await uploadImageToTwitter(client, imageUrl);
        mediaIds.push(mediaUpload);
        console.log('✅ Image uploaded to Twitter');
      } catch (imageError) {
        console.warn('⚠️ Failed to upload image, posting without image:', imageError.message);
      }
    }
    
    const tweetOptions = { text: content };
    if (mediaIds.length > 0) {
      tweetOptions.media = { media_ids: mediaIds };
    }
    
    const result = await client.v2.tweet(tweetOptions);
    console.log('✅ Posted to Twitter:', result.data.id);
    return result;
  } catch (error) {
    console.error('❌ Twitter posting failed:', error);
    throw error;
  }
}


// Fetch URL metadata for link card embeds
async function fetchUrlMetadata(url) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https:') ? https : http;
    
    const req = client.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; BlogBot/1.0)'
      }
    }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`Failed to fetch ${url}: ${res.statusCode}`));
        return;
      }
      
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          // Extract title
          const titleMatch = data.match(/<title[^>]*>([^<]+)<\/title>/i) || 
                            data.match(/<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i);
          const title = titleMatch ? titleMatch[1].trim() : 'Link';
          
          // Extract description
          const descMatch = data.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i) ||
                           data.match(/<meta[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["']/i);
          const description = descMatch ? descMatch[1].trim() : '';
          
          // Extract image
          const imageMatch = data.match(/<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i);
          const image = imageMatch ? imageMatch[1].trim() : null;
          
          resolve({ title, description, image, uri: url });
        } catch (error) {
          reject(error);
        }
      });
    });
    
    req.on('error', reject);
    req.setTimeout(10000, () => {
      req.destroy();
      reject(new Error('Request timeout'));
    });
  });
}

// Upload image to Bluesky
async function uploadImageToBluesky(rpc, imageUrl) {
  const { ok } = await import('@atcute/client');

  return new Promise((resolve, reject) => {
    const client = imageUrl.startsWith('https:') ? https : http;
    
    const req = client.get(imageUrl, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`Failed to fetch image: ${res.statusCode}`));
        return;
      }
      
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', async () => {
        try {
          const buffer = Buffer.concat(chunks);
          const contentType = res.headers['content-type'] || 'image/jpeg';
          
          const data = await ok(rpc.post('com.atproto.repo.uploadBlob', {
            input: buffer,
            headers: { 'content-type': contentType }
          }));

          resolve(data.blob);
        } catch (error) {
          reject(error);
        }
      });
    });
    
    req.on('error', reject);
    req.setTimeout(10000, () => {
      req.destroy();
      reject(new Error('Image request timeout'));
    });
  });
}

// Create embed card for Bluesky
async function createBlueskyEmbed(rpc, url) {
  try {
    const metadata = await fetchUrlMetadata(url);
    
    const embed = {
      $type: 'app.bsky.embed.external',
      external: {
        uri: url,
        title: metadata.title,
        description: metadata.description || ''
      }
    };
    
    // Add thumb if image is available
    if (metadata.image) {
      try {
        const thumb = await uploadImageToBluesky(rpc, metadata.image);
        embed.external.thumb = thumb;
      } catch (imageError) {
        console.warn('Failed to upload image, continuing without thumb:', imageError.message);
      }
    }
    
    return embed;
  } catch (error) {
    console.warn('Failed to create embed card:', error.message);
    return null;
  }
}

// Bluesky API client
async function postToBluesky(content) {
  const { Client, ok } = await import('@atcute/client');
  const { PasswordSession } = await import('@atcute/password-session');

  try {
    const session = await PasswordSession.login({
      service: process.env.BLUESKY_SERVICE || 'https://bsky.social',
      identifier: process.env.BLUESKY_HANDLE,
      password: process.env.BLUESKY_PASSWORD,
    });
    const rpc = new Client({ handler: session });

    // Facet detection for links, mentions, hashtags (mentions resolved to DIDs)
    const facets = await detectAndResolveFacets(content, async (handle) => {
      const data = await ok(rpc.get('com.atproto.identity.resolveHandle', { params: { handle } }));
      return data.did;
    });

    const postData = {
      $type: 'app.bsky.feed.post',
      text: content,
      facets,
      createdAt: new Date().toISOString(),
    };

    // Extract URLs from content to create embed cards
    const urlRegex = /https?:\/\/[^\s]+/g;
    const urls = content.match(urlRegex);
    
    if (urls && urls.length > 0) {
      // Use the first URL for embed card (Bluesky supports one embed per post)
      const embed = await createBlueskyEmbed(rpc, urls[0]);
      if (embed) {
        postData.embed = embed;
      }
    }

    const result = await ok(rpc.post('com.atproto.repo.createRecord', {
      input: {
        repo: session.session.did,
        collection: 'app.bsky.feed.post',
        record: postData,
      },
    }));
    
    console.log('✅ Posted to Bluesky:', result.uri);
    return result;
  } catch (error) {
    console.error('❌ Bluesky posting failed:', error);
    throw error;
  }
}

// Parse blog post metadata
function parseBlogPost(filePath) {
  const fullPath = path.resolve(filePath);
  const raw = fs.readFileSync(fullPath, 'utf-8');
  
  // Parse JSON frontmatter
  const jsonMatch = raw.match(/^{[\s\S]*?}/);
  if (!jsonMatch) {
    throw new Error(`No JSON frontmatter found in ${filePath}`);
  }
  
  let meta;
  try {
    meta = JSON.parse(jsonMatch[0]);
  } catch {
    throw new Error(`Invalid JSON frontmatter in ${filePath}`);
  }
  
  // Extract year, month, day, slug from file path
  const parts = filePath.split(path.sep);
  const year = parts[parts.length - 2];
  const file = parts[parts.length - 1];
  
  const match = file.match(/(\d{2})-(\d{2})-(.+)\.md$/);
  if (!match) {
    throw new Error(`Malformed file name: ${file}`);
  }
  
  const [, month, day, slug] = match;
  
  return {
    ...meta,
    year,
    month,
    day,
    slug,
    filePath: fullPath
  };
}

// Generate hashtags from tags
function generateHashtags(tags) {
  if (!tags || !Array.isArray(tags)) return '';
  
  return tags
    .map(tag => `#${tag.replace(/[\s-]+/g, '').toLowerCase()}`)
    .join(' ');
}

// Generate blog URL
function generateBlogUrl(post) {
  const baseUrl = process.env.WEBSITE_URL || 'https://your-website.com';
  return `${baseUrl}/blog/${post.year}/${post.month}/${post.day}/${post.slug}`;
}

// Generate blog post image URL
function generateBlogImageUrl(post) {
  const baseUrl = process.env.WEBSITE_URL || 'https://your-website.com';
  // Use post.image if available, otherwise fall back to default embed.png
  if (post.image) {
    // Handle both relative and absolute image paths
    if (post.image.startsWith('http')) {
      return post.image;
    } else if (post.image.startsWith('/')) {
      return `${baseUrl}${post.image}`;
    } else {
      return `${baseUrl}/${post.image}`;
    }
  }
  return `${baseUrl}/embed.png`;
}

// Format social media post
function formatSocialPost(post) {
  const blogUrl = generateBlogUrl(post);
  const hashtags = generateHashtags(post.tags);
  
  let content = `New blog post: ${post.title}\n\n${blogUrl}`;
  
  if (hashtags) {
    content += `\n\n${hashtags}`;
  }
  
  // Check Twitter character limit (280 chars)
  if (content.length > 280) {
    // Truncate title if needed
    const availableChars = 280 - blogUrl.length - (hashtags ? hashtags.length + 2 : 0) - 15; // "New blog post: " + newlines
    const truncatedTitle = post.title.length > availableChars 
      ? post.title.substring(0, availableChars - 3) + '...'
      : post.title;
    
    content = `New blog post: ${truncatedTitle}\n\n${blogUrl}`;
    if (hashtags) {
      content += `\n\n${hashtags}`;
    }
  }
  
  return content;
}

// Main function
async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.log('No new blog posts to process.');
    return;
  }
  
  const newPostFiles = args[0].trim().split(' ').filter(f => f);
  
  if (newPostFiles.length === 0) {
    console.log('No new blog posts detected.');
    return;
  }
  
  console.log(`Processing ${newPostFiles.length} new blog post(s):`);
  
  for (const filePath of newPostFiles) {
    try {
      console.log(`\n📝 Processing: ${filePath}`);
      
      const post = parseBlogPost(filePath);
      console.log(`📄 Title: ${post.title}`);
      console.log(`👤 Author: ${post.author}`);
      console.log(`🏷️  Tags: ${post.tags ? post.tags.join(', ') : 'None'}`);
      
      const socialContent = formatSocialPost(post);
      const imageUrl = generateBlogImageUrl(post);
      console.log(`📱 Social media content:\n${socialContent}`);
      console.log(`🖼️  Image URL: ${imageUrl}`);
      
      // Post to Twitter
      if (process.env.TWITTER_API_KEY && process.env.TWITTER_API_SECRET) {
        try {
          await postToTwitter(socialContent, imageUrl);
        } catch (error) {
          console.error('Twitter posting failed, continuing with other platforms...');
        }
      } else {
        console.log('⚠️  Twitter credentials not configured, skipping Twitter post');
      }
      
      // Post to Bluesky
      if (process.env.BLUESKY_HANDLE && process.env.BLUESKY_PASSWORD) {
        try {
          await postToBluesky(socialContent);
        } catch (error) {
          console.error('Bluesky posting failed, continuing...');
        }
      } else {
        console.log('⚠️  Bluesky credentials not configured, skipping Bluesky post');
      }
      
    } catch (error) {
      console.error(`❌ Error processing ${filePath}:`, error.message);
    }
  }
}

// Run if called directly
if (require.main === module) {
  main().catch(console.error);
}

module.exports = { parseBlogPost, formatSocialPost, generateHashtags, generateBlogUrl, generateBlogImageUrl };