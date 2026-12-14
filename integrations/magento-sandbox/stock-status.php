<?php
// CLI fixture only: set every source item of one SKU in stock (1) or out of stock (0).
use Magento\Framework\App\Bootstrap;
use Magento\InventoryApi\Api\GetSourceItemsBySkuInterface;
use Magento\InventoryApi\Api\SourceItemsSaveInterface;

if (PHP_SAPI !== 'cli' || !is_file('/var/www/html/var/pivota-sample-ready') ||
    !is_string($argv[1] ?? null) || !in_array($argv[2] ?? '', ['0', '1'], true)) {
    exit(2);
}
require '/var/www/html/app/bootstrap.php';
$om = Bootstrap::create(BP, $_SERVER)->getObjectManager();
$om->get(Magento\Framework\App\State::class)->setAreaCode('adminhtml');
$items = $om->get(GetSourceItemsBySkuInterface::class)->execute($argv[1]);
if (!$items) {
    exit(3);
}
foreach ($items as $item) {
    $item->setStatus((int) $argv[2]);
}
$om->get(SourceItemsSaveInterface::class)->execute($items);
