const fs = require('fs');
const path = require('path');

function toEnvKey(name) {
  return `INPUT_${name.replace(/[^a-zA-Z0-9_]/g, '_').toUpperCase()}`;
}

function getInput(name, options = {}) {
  const value = process.env[toEnvKey(name)] || '';
  const trimmed = value.trim();
  if (options.required && !trimmed) {
    throw new Error(`Input required and not supplied: ${name}`);
  }
  return trimmed;
}

function parseBoolean(value, fallback = false) {
  if (!value) return fallback;
  return ['true', '1', 'yes', 'on'].includes(value.toLowerCase());
}

function buildRegex(pattern) {
  if (!pattern) {
    return null;
  }

  const trimmed = pattern.trim();
  if (!trimmed) {
    return null;
  }

  const delimiterMatch = trimmed.match(/^\/(.*)\/(\w*)$/);
  if (delimiterMatch) {
    try {
      return new RegExp(delimiterMatch[1], delimiterMatch[2]);
    } catch (error) {
      warning(`Failed to parse custom regex '${pattern}': ${error.message}`);
      return null;
    }
  }

  try {
    return new RegExp(trimmed, 'i');
  } catch (error) {
    warning(`Failed to parse custom regex '${pattern}': ${error.message}`);
    return null;
  }
}

function info(message) {
  console.log(message);
}

function warning(message) {
  console.warn(message);
}

function error(message) {
  console.error(message);
}

function setOutput(name, value) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) {
    warning('GITHUB_OUTPUT is not defined; outputs will not be persisted.');
    return;
  }
  fs.appendFileSync(outputPath, `${name}=${value}\n`);
}

function setFailed(message) {
  error(message);
  process.exitCode = 1;
}

function readEventPayload() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) {
    throw new Error('GITHUB_EVENT_PATH is not defined.');
  }
  const payload = fs.readFileSync(eventPath, 'utf8');
  return JSON.parse(payload);
}

function getRepo() {
  const repoValue = process.env.GITHUB_REPOSITORY;
  if (!repoValue) {
    throw new Error('GITHUB_REPOSITORY is not defined.');
  }
  const [owner, repo] = repoValue.split('/');
  return { owner, repo };
}

const defaultApiBase = 'https://api.github.com';

async function request(token, method, url, body) {
  const base = process.env.GITHUB_API_URL || defaultApiBase;
  const fullUrl = url.startsWith('http') ? url : `${base}${url}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'binbandit-hacktobersentinel',
  };
  let finalBody;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    finalBody = JSON.stringify(body);
  }

  const response = await fetch(fullUrl, {
    method,
    headers,
    body: finalBody,
  });

  const contentType = response.headers.get('content-type') || '';
  const responseText = await response.text();
  const payload = contentType.includes('application/json') && responseText
    ? JSON.parse(responseText)
    : responseText;

  if (!response.ok) {
    const message = payload && payload.message ? payload.message : response.statusText;
    const details = typeof payload === 'string' ? payload : JSON.stringify(payload);
    throw new Error(`GitHub API request failed: ${method} ${fullUrl} -> ${response.status} ${message} ${details}`);
  }

  return {
    data: payload,
    headers: response.headers,
    status: response.status,
  };
}

function parseNextLink(linkHeader) {
  if (!linkHeader) return null;
  const parts = linkHeader.split(',');
  for (const part of parts) {
    const match = part.match(/<([^>]+)>;\s*rel="([^"]+)"/);
    if (match && match[2] === 'next') {
      return match[1];
    }
  }
  return null;
}

async function paginate(token, initialUrl) {
  const results = [];
  let url = initialUrl;
  while (url) {
    const { data, headers } = await request(token, 'GET', url);
    if (Array.isArray(data)) {
      results.push(...data);
    }
    url = parseNextLink(headers.get('link'));
  }
  return results;
}

async function ensureLabel(token, owner, repo, labelName) {
  try {
    await request(token, 'GET', `/repos/${owner}/${repo}/labels/${encodeURIComponent(labelName)}`);
  } catch (err) {
    if (err.message.includes('404')) {
      info(`Label '${labelName}' missing, creating.`);
      await request(token, 'POST', `/repos/${owner}/${repo}/labels`, {
        name: labelName,
        color: 'B60205',
        description: 'Flagged by HacktoberSentinel as potential spam.',
      });
    } else {
      throw err;
    }
  }
}

async function run() {
  try {
    const eventName = process.env.GITHUB_EVENT_NAME;
    if (eventName !== 'pull_request' && eventName !== 'pull_request_target') {
      info(`Event '${eventName}' is unsupported. Exiting.`);
      return;
    }

    const payload = readEventPayload();
    const pullRequest = payload.pull_request;
    if (!pullRequest) {
      throw new Error('No pull request payload found.');
    }

    const token = getInput('github-token', { required: true });
    const repoInfo = getRepo();
    const pullNumber = pullRequest.number;

    const closeSpam = parseBoolean(getInput('close-spam'));
    const minScore = Number(getInput('min-score') || '2');
    const labelName = getInput('label-name') || 'spam';
    const commentMessage =
      getInput('comment-message') ||
      'This PR appears low-effort (e.g., README tweak). Please review our contrib guide. For Hacktoberfest tips: https://hacktoberfest.com/participation/#spam';

    const customRegex = buildRegex(getInput('custom-regex'));
    const enableReadmeOnly = parseBoolean(getInput('enable-readme-only') || 'true', true);
    const enableContributorRegex = parseBoolean(getInput('enable-contributor-regex') || 'true', true);
    const enableGenericBody = parseBoolean(getInput('enable-generic-body') || 'true', true);
    const enableNewContributor = parseBoolean(getInput('enable-new-contributor') || 'true', true);
    const enableCustomRegex = parseBoolean(getInput('enable-custom-regex') || 'true', true);
    const newbieThreshold = Number(getInput('new-contributor-threshold') || '5');

    info(`Evaluating PR #${pullNumber} in ${repoInfo.owner}/${repoInfo.repo}`);

    const files = await paginate(
      token,
      `/repos/${repoInfo.owner}/${repoInfo.repo}/pulls/${pullNumber}/files?per_page=100`,
    );

    const diffText = files
      .map((file) => file.patch)
      .filter(Boolean)
      .join('\n');

    const matchedRules = [];
    let score = 0;

    if (enableReadmeOnly) {
      const readmeOnly =
        files.length === 1 && files[0].filename.toLowerCase() === 'readme.md';
      info(`Rule readme-only: ${readmeOnly}`);
      if (readmeOnly) {
        score += 1;
        matchedRules.push('readme-only');
      }
    }

    if (enableContributorRegex) {
      const contributorRegex = /\+\s*[-*]\s*\[.+?\]\(@.+?\)/;
      const addsContributor = contributorRegex.test(diffText);
      info(`Rule contributor-regex: ${addsContributor}`);
      if (addsContributor) {
        score += 1;
        matchedRules.push('contributor-regex');
      }
    }

    if (enableGenericBody) {
      const bodyText = `${pullRequest.title || ''}\n${pullRequest.body || ''}`;
      const genericPatterns = [
        /fixed typo/i,
        /minor (change|fix)/i,
        /added my name/i,
        /update(?:d)? readme/i,
        /test commit/i,
        /hacktoberfest/i,
      ];
      const genericBody = genericPatterns.some((regex) => regex.test(bodyText));
      info(`Rule generic-body: ${genericBody}`);
      if (genericBody) {
        score += 1;
        matchedRules.push('generic-body');
      }
    }

    if (enableNewContributor) {
      const author = pullRequest.user.login;
      const { data: user } = await request(
        token,
        'GET',
        `/users/${encodeURIComponent(author)}`,
      );
      const newbie = (user.public_repos || 0) < newbieThreshold;
      info(`Rule new-contributor (<${newbieThreshold} public repos): ${newbie}`);
      if (newbie) {
        score += 1;
        matchedRules.push('new-contributor');
      }
    }

    if (enableCustomRegex && customRegex) {
      const customMatched = customRegex.test(diffText) || customRegex.test(pullRequest.body || '');
      info(`Rule custom-regex: ${customMatched}`);
      if (customMatched) {
        score += 1;
        matchedRules.push('custom-regex');
      }
    }

    info(`Spam score: ${score} (threshold: ${minScore})`);

    if (score >= minScore) {
      await ensureLabel(token, repoInfo.owner, repoInfo.repo, labelName);
      await request(token, 'POST', `/repos/${repoInfo.owner}/${repoInfo.repo}/issues/${pullNumber}/labels`, {
        labels: [labelName],
      });

      await request(token, 'POST', `/repos/${repoInfo.owner}/${repoInfo.repo}/issues/${pullNumber}/comments`, {
        body: commentMessage,
      });

      if (closeSpam) {
        await request(token, 'PATCH', `/repos/${repoInfo.owner}/${repoInfo.repo}/pulls/${pullNumber}`, {
          state: 'closed',
        });
        info('PR closed due to spam threshold.');
      }

      setOutput('flagged', 'true');
    } else {
      info('PR not flagged.');
      setOutput('flagged', 'false');
    }

    setOutput('score', String(score));
    setOutput('matched-rules', matchedRules.join(','));
  } catch (err) {
    setFailed(err.message);
  }
}

run();
