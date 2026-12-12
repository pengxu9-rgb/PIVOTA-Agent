#!/usr/bin/env bash
set -euo pipefail
# Magento Open Source release packages from the public Mage-OS mirror.
mirror=https://mirror.mage-os.org
if [[ ! -f composer.json ]]; then
  composer create-project --repository-url="$mirror" --no-install --no-interaction \
    magento/project-community-edition=2.4.8-p5 /tmp/magento-project
  cp -a /tmp/magento-project/. .
fi
composer install --no-interaction --no-dev --prefer-dist
if [[ ! -f app/etc/env.php ]]; then
  php -d memory_limit=-1 bin/magento setup:install \
    --base-url=http://127.0.0.1:18080/ --db-host=db --db-name=magento \
    --db-user=magento --db-password=local-only --backend-frontname=admin \
    --search-engine=opensearch --opensearch-host=search --opensearch-port=9200 \
    --language=en_US --currency=USD --timezone=UTC --use-rewrites=1
fi
if [[ ! -f var/pivota-sample-ready ]]; then
  php -d memory_limit=-1 bin/magento sampledata:deploy
  php -d memory_limit=-1 bin/magento setup:upgrade
  php bin/magento config:set payment/checkmo/active 1
  php bin/magento config:set carriers/flatrate/active 1
  php bin/magento config:set system/smtp/disable 1
  php /sandbox/coupon.php
  php -d memory_limit=-1 bin/magento indexer:reindex
  php bin/magento cache:flush
  touch var/pivota-sample-ready
else
  # The search container can be replaced independently of the application database.
  php -d memory_limit=-1 bin/magento indexer:reindex catalogsearch_fulltext
fi
# API-only development server. No HTTPS/public deployment or production config.
exec php -d memory_limit=1G -S 0.0.0.0:8080 -t pub pub/index.php
