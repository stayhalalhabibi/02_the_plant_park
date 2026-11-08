import CategorySections from "./CategorySections";

function Plants({ onCartUpdate, searchQuery = "" }) {
  return (
    <CategorySections
      selectedCategory="plants"
      onCartUpdate={onCartUpdate}
      searchQuery={searchQuery}
    />
  );
}

export default Plants;