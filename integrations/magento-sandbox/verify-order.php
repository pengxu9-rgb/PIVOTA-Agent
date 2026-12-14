<?php
use Magento\Framework\App\Bootstrap;
require '/var/www/html/app/bootstrap.php';
$om = Bootstrap::create(BP, $_SERVER)->getObjectManager();
$om->get(Magento\Framework\App\State::class)->setAreaCode('adminhtml');
$order = $om->get(Magento\Sales\Api\OrderRepositoryInterface::class)->get((int)$argv[1]);
if (($argv[2] ?? '') === 'cancel') {
    if ($order->getCustomerEmail() !== 'sandbox@example.invalid'
        || $order->getPayment()->getMethod() !== 'checkmo'
        || $order->getCouponCode() !== 'PIVOTA-SANDBOX') {
        throw new RuntimeException('Order is outside the local test fixture');
    }
    if (!$om->get(Magento\Sales\Api\OrderManagementInterface::class)->cancel($order->getEntityId())) {
        throw new RuntimeException('Magento declined cancellation');
    }
    $order = $om->get(Magento\Sales\Api\OrderRepositoryInterface::class)->get((int)$argv[1]);
}
$quote = $om->get(Magento\Quote\Api\CartRepositoryInterface::class)->get($order->getQuoteId());
echo json_encode([
    'id' => $order->getEntityId(), 'number' => $order->getIncrementId(),
    'status' => $order->getStatus(), 'currency' => $order->getOrderCurrencyCode(),
    'total' => $order->getGrandTotal(), 'method' => $order->getPayment()->getMethod(),
    'quote_active' => (bool)$quote->getIsActive(),
    'skus' => array_values(array_map(fn($item) => $item->getSku(), $order->getAllVisibleItems())),
    'coupon' => $order->getCouponCode()
], JSON_THROW_ON_ERROR);
