import json
import urllib.request
import re
import os
import sys

KEY = "d3a7e4b2c1f94856a9d0b3c2e1f4a5b6"
HOST = "protectedshare.me"
KEY_LOCATION = f"https://{HOST}/{KEY}.txt"
SITEMAP_PATH = "apps/web/.next/server/app/sitemap.xml.body"

def main():
    xml_data = ""
    if os.path.exists(SITEMAP_PATH):
        with open(SITEMAP_PATH, "r", encoding="utf-8") as f:
            xml_data = f.read()
    else:
        print(f"Local sitemap not found at {SITEMAP_PATH}. Attempting HTTP fallback fetch...")
        try:
            url = f"https://{HOST}/sitemap.xml"
            with urllib.request.urlopen(url, timeout=60) as response:
                xml_data = response.read().decode("utf-8")
            print("Successfully fetched sitemap via HTTP.")
        except Exception as e:
            print(f"Error: Unable to load sitemap locally or via HTTP: {e}")
            return 1

    # Extract all <loc> tags from the sitemap
    urls = re.findall(r'<loc>(.*?)</loc>', xml_data)

    if not urls:
        print("No URLs found in sitemap.")
        return 1

    print(f"Found {len(urls)} URLs in sitemap.")

    # Prepare IndexNow payload
    payload = {
        "host": HOST,
        "key": KEY,
        "keyLocation": KEY_LOCATION,
        "urlList": urls
    }

    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        "https://api.indexnow.org/indexnow",
        data=data,
        headers={"Content-Type": "application/json; charset=utf-8"}
    )

    # Any failure exits non-zero so the workflow run shows it instead of passing.
    try:
        response = urllib.request.urlopen(req, timeout=60)
        print(f"IndexNow submission successful! Status: {response.status}")
    except urllib.error.HTTPError as e:
        print(f"Failed to submit to IndexNow: HTTP {e.code} - {e.reason}")
        print(e.read().decode('utf-8'))
        return 1
    except OSError as e:
        # URLError (DNS, refused connections) and timeouts.
        print(f"Failed to submit to IndexNow: {getattr(e, 'reason', e)}")
        return 1
    return 0

if __name__ == "__main__":
    sys.exit(main())
