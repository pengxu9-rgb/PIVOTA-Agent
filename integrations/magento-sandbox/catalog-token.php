<?php
// CLI fixture only. The token is consumed over a private subprocess pipe.
use Magento\Framework\App\Bootstrap;
use Magento\Integration\Api\AuthorizationServiceInterface;
use Magento\Integration\Api\IntegrationServiceInterface;
use Magento\Integration\Api\OauthServiceInterface;
use Magento\Integration\Model\Integration;

if (PHP_SAPI !== 'cli' || !is_file('/var/www/html/var/pivota-sample-ready') ||
    !in_array($argv[1] ?? '', ['issue', 'revoke'], true)) {
    exit(2);
}
require '/var/www/html/app/bootstrap.php';
$om = Bootstrap::create(BP, $_SERVER)->getObjectManager();
$om->get(Magento\Framework\App\State::class)->setAreaCode('adminhtml');
$service = $om->get(IntegrationServiceInterface::class);
$oauth = $om->get(OauthServiceInterface::class);
$name = 'Pivota ephemeral local catalog test';
$integration = $service->findByName($name);
if ($argv[1] === 'revoke') {
    if ($integration->getId()) {
        $oauth->deleteConsumer($integration->getConsumerId());
        if ($service->findByName($name)->getId()) {
            $service->delete($integration->getId());
        }
    }
    exit;
}
if ($integration->getId()) {
    fwrite(STDERR, "Local test integration already in use.\n");
    exit(1);
}
$integration = $service->create(['name' => $name, 'status' => Integration::STATUS_ACTIVE]);
$om->get(AuthorizationServiceInterface::class)->grantPermissions($integration->getId(), ['Magento_Catalog::products']);
$oauth->createAccessToken($integration->getConsumerId());
echo $oauth->getAccessToken($integration->getConsumerId())->getToken();
